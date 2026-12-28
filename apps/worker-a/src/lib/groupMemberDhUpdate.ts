/**
 * 成员 DH 公钥变更同步：成员节点 → 群主节点。
 *
 * 背景：成员重新生成私信身份（X25519）后，本地 member_dh_pubkey 更新为新钥，
 * 但群主库里的旧 member_dh_pubkey 与旧 epoch wrap 仍绑定旧身份，导致「群密钥无法解锁」。
 * 成员打开群聊登记 DH 时，把新公钥以节点 Ed25519 私钥签名发回群主；群主验签后
 * 用持钥表当前 epoch 群钥为新 DH 重新代封，并把新包裹随响应返回给成员节点落库。
 */
import {
  GROUP_MEMBER_DH_UPDATE_KIND,
  parseGroupMemberDhUpdate,
  randomDmNonceHex,
  signGroupMemberDhUpdate,
  verifyGroupMemberDhUpdate,
} from '@hailuo/shared-crypto';
import type { Env } from '../env';
import { resolveIdentityDb } from '../db/bindings';
import { fetchOutboundPeer } from './fetchOutboundPeer';
import { messagingDb } from './messagingDb';
import { normalizeGroupMemberUrl } from './groupMemberUrl';
import { resealCurrentEpochForMemberWithDh } from './groupOwnerSeal';

export type NotifyOwnerMemberDhUpdateResult = {
  ownerSynced: boolean;
  wrapped_key_json?: string;
  epoch?: number;
  error_code?: string;
};

function normalizeDhPubkey(raw: string): string {
  const v = raw.trim().toLowerCase();
  return /^[0-9a-f]{64}$/.test(v) ? v : '';
}

/** 成员节点调用：签名后经出站安全网关发往群主 Worker B `/groups/member-dh-update`。 */
export async function notifyOwnerMemberDhUpdate(
  env: Env,
  input: {
    groupId: string;
    ownerWorkerBUrl: string;
    memberWorkerBUrl: string;
    memberHandle: string;
    memberDhPubkey: string;
  },
): Promise<NotifyOwnerMemberDhUpdateResult> {
  const ownerUrl = normalizeGroupMemberUrl(input.ownerWorkerBUrl).replace(/\/+$/, '');
  const memberUrl = normalizeGroupMemberUrl(input.memberWorkerBUrl);
  const dh = normalizeDhPubkey(input.memberDhPubkey);
  const handle = input.memberHandle.trim().toLowerCase();
  if (!ownerUrl || !memberUrl || !dh || !handle) return { ownerSynced: false };

  const unsigned = {
    v: 1 as const,
    kind: GROUP_MEMBER_DH_UPDATE_KIND,
    group_id: input.groupId.trim(),
    member_worker_b_url: memberUrl,
    member_handle: handle,
    member_dh_pubkey: dh,
    timestamp: new Date().toISOString(),
    nonce: randomDmNonceHex(16),
  };
  const sig = await signGroupMemberDhUpdate(unsigned, env.ED25519_PRIVATE_KEY);
  const envelope = { ...unsigned, sig };
  try {
    const fetched = await fetchOutboundPeer(env, `${ownerUrl}/groups/member-dh-update`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(envelope),
      timeoutMs: 5_000,
    });
    if (!fetched.ok) return { ownerSynced: false };
    const res = fetched.response;
    const body = (await res.json().catch(() => null)) as {
      ok?: boolean;
      data?: {
        wrapped_key_json?: unknown;
        epoch?: unknown;
      };
      error_code?: string;
    } | null;
    if (!res.ok || !body?.ok) {
      return { ownerSynced: false, error_code: body?.error_code ?? 'GROUP_OWNER_REJECTED' };
    }
    const wrapped =
      typeof body.data?.wrapped_key_json === 'string' && body.data.wrapped_key_json.trim()
        ? body.data.wrapped_key_json
        : undefined;
    const epoch =
      typeof body.data?.epoch === 'number' && Number.isSafeInteger(body.data.epoch)
        ? body.data.epoch
        : undefined;
    return { ownerSynced: true, wrapped_key_json: wrapped, epoch };
  } catch {
    return { ownerSynced: false };
  }
}

export type ServeMemberDhUpdateResult =
  | {
      ok: true;
      data: {
        group_id: string;
        member_worker_b_url: string;
        member_dh_pubkey: string;
        updated: boolean;
        resealed: boolean;
        epoch: number;
        wrapped_key_json?: string;
      };
    }
  | {
      ok: false;
      status: 400 | 403 | 404 | 409 | 503;
      error_code: string;
      message: string;
    };

/** 群主节点内部入口：验签 + 防重放 + 更新 DH + 重封当前 epoch 包裹。 */
export async function serveMemberDhUpdateOnOwner(
  env: Env,
  raw: unknown,
): Promise<ServeMemberDhUpdateResult> {
  const envelope = parseGroupMemberDhUpdate(raw);
  if (!envelope) {
    return {
      ok: false,
      status: 400,
      error_code: 'GROUP_ENVELOPE_INVALID',
      message: '成员 DH 更新信封无效或已过期',
    };
  }

  const db = messagingDb(env);
  const group = await db
    .prepare(`SELECT epoch, owner_worker_b_url, dissolved_at FROM groups WHERE group_id = ? LIMIT 1`)
    .bind(envelope.group_id)
    .first<{ epoch: number; owner_worker_b_url: string; dissolved_at: string | null }>();
  if (!group || group.dissolved_at) {
    return { ok: false, status: 404, error_code: 'GROUP_NOT_FOUND', message: '群不存在或已解散' };
  }

  const local = await resolveIdentityDb(env)
    .prepare(`SELECT worker_b_url FROM users LIMIT 1`)
    .first<{ worker_b_url: string }>();
  const localUrl = normalizeGroupMemberUrl(local?.worker_b_url ?? '');
  if (!localUrl || localUrl !== normalizeGroupMemberUrl(group.owner_worker_b_url)) {
    return {
      ok: false,
      status: 403,
      error_code: 'GROUP_NOT_MEMBER',
      message: '仅群主节点处理成员 DH 更新',
    };
  }

  const memberUrl = normalizeGroupMemberUrl(envelope.member_worker_b_url);
  if (!memberUrl || memberUrl !== envelope.member_worker_b_url) {
    return { ok: false, status: 400, error_code: 'GROUP_ENVELOPE_INVALID', message: '成员地址无效' };
  }
  const member = await db
    .prepare(
      `SELECT member_pubkey, member_handle, role, status, member_dh_pubkey
         FROM group_members WHERE group_id = ? AND member_worker_b_url = ? LIMIT 1`,
    )
    .bind(envelope.group_id, memberUrl)
    .first<{
      member_pubkey: string;
      member_handle: string;
      role: string;
      status: string;
      member_dh_pubkey: string | null;
    }>();
  if (!member || (member.status !== 'active' && member.status !== 'pending')) {
    return { ok: false, status: 403, error_code: 'GROUP_NOT_MEMBER', message: '非在册成员' };
  }
  if (member.role === 'owner') {
    return { ok: false, status: 400, error_code: 'GROUP_ENVELOPE_INVALID', message: '群主自身包裹不通过 DH 更新' };
  }
  if (
    member.member_handle.trim().toLowerCase() !== envelope.member_handle.trim().toLowerCase() ||
    !(await verifyGroupMemberDhUpdate(envelope, member.member_pubkey))
  ) {
    return { ok: false, status: 403, error_code: 'GROUP_ENVELOPE_INVALID', message: '成员 DH 更新验签失败' };
  }

  // 成员签名的 nonce 一次性消费，防止重放触发重复代封/写库。
  const nowIso = new Date().toISOString();
  const nonce = await db
    .prepare(`INSERT OR IGNORE INTO group_nonces (group_id, nonce, created_at) VALUES (?, ?, ?)`)
    .bind(envelope.group_id, envelope.nonce, nowIso)
    .run();
  if (!nonce.success || typeof nonce.meta.changes !== 'number') {
    return { ok: false, status: 503, error_code: 'GROUP_DH_UPDATE_UNAVAILABLE', message: '成员 DH 更新暂不可用' };
  }
  if (nonce.meta.changes === 0) {
    return { ok: false, status: 409, error_code: 'GROUP_NONCE_REPLAY', message: '成员 DH 更新重复' };
  }

  const oldDh = normalizeDhPubkey(member.member_dh_pubkey ?? '');
  const newDh = envelope.member_dh_pubkey;
  const dhChanged = oldDh !== newDh;

  if (member.status === 'pending') {
    if (dhChanged) {
      // 待审批成员只登记新 DH；审批通过时 OWNER-KEY-3 会按该 DH 代封当前 epoch。
      await db.batch([
        db
          .prepare(
            `UPDATE group_members SET member_dh_pubkey = ? WHERE group_id = ? AND member_worker_b_url = ?`,
          )
          .bind(newDh, envelope.group_id, memberUrl),
        db
          .prepare(
            `UPDATE group_pending_members SET member_dh_pubkey = ? WHERE group_id = ? AND member_worker_b_url = ?`,
          )
          .bind(newDh, envelope.group_id, memberUrl),
      ]);
    }
    return {
      ok: true,
      data: {
        group_id: envelope.group_id,
        member_worker_b_url: memberUrl,
        member_dh_pubkey: newDh,
        updated: dhChanged,
        resealed: false,
        epoch: group.epoch,
      },
    };
  }

  const existingWrap = await db
    .prepare(
      `SELECT 1 AS ok FROM group_wrapped_keys
        WHERE group_id = ? AND epoch = ? AND member_worker_b_url = ? LIMIT 1`,
    )
    .bind(envelope.group_id, group.epoch, memberUrl)
    .first<{ ok: number }>();

  if (!dhChanged && existingWrap) {
    return {
      ok: true,
      data: {
        group_id: envelope.group_id,
        member_worker_b_url: memberUrl,
        member_dh_pubkey: newDh,
        updated: false,
        resealed: false,
        epoch: group.epoch,
      },
    };
  }

  const resealed = await resealCurrentEpochForMemberWithDh(
    env,
    envelope.group_id,
    memberUrl,
    newDh,
  );
  if (!resealed.sealed) {
    if (resealed.reason === 'owner_key_missing') {
      return {
        ok: false,
        status: 503,
        error_code: 'GROUP_OWNER_KEY_MISSING',
        message: '群主节点尚未托管当前 epoch 群密钥，无法重封',
      };
    }
    return {
      ok: false,
      status: 503,
      error_code: 'GROUP_WRAP_UNAVAILABLE',
      message: '群密钥重封暂不可用',
    };
  }

  return {
    ok: true,
    data: {
      group_id: envelope.group_id,
      member_worker_b_url: memberUrl,
      member_dh_pubkey: newDh,
      updated: dhChanged,
      resealed: true,
      epoch: resealed.epoch,
      wrapped_key_json: resealed.wrapped_key_json,
    },
  };
}
