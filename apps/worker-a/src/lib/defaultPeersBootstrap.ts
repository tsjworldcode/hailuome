/**
 * DEFAULT-PEERS-1 · 新节点首次部署默认关注/加好友引导（Worker A Cron 认领）
 *
 * 流程：
 *   1) 首次部署 seed-default-owner.mjs 写入站主凭证时，同时写入
 *      system_config.default_peers_bootstrap_pending = 'true'（只在首次部署生效）。
 *   2) Worker A Cron 每分钟检查该标记；一旦本地站主已完成注册（users 行有 handle/pubkey/worker_b_url），
 *      对三个默认节点执行：
 *        - 写入本地 follows（跳过自身节点；INSERT OR IGNORE，用户之后取关不会被重新加回）
 *        - 发起好友申请（内部 allowAlreadyFollowing，避免与自动关注冲突）
 *   3) 全部处理完后把 pending 置为 'false'，之后不再执行。
 *
 * 幂等/失败策略：
 *   - 本地 users 尚未注册完成 → 保留 pending，下个 Cron 继续等。
 *   - 单个默认节点申请失败 → 记录结果并继续其它节点；投递失败写 inbox_status='pending_retry'，
 *     由既有 friend-request-gc Cron 在 24h 内重试投递（不重复插 friend_requests）。
 *   - 本函数不抛异常（Cron fail-soft）。
 */
import { generateId, nowISO, randomNonceHex } from '@hailuo/shared-utils';
import type { Env } from '../env';
import { resolveContentDb, resolveIdentityDb } from '../db/bindings';
import { parseDefaultPeersJson, type DefaultPeer } from './defaultPeers';
import { resolveLocalNodeUrlAliases, isLocalNodeUrlMatch } from './localPublicBaseUrl';
import { validateTarget, insertRequest } from './friendRequests';
import {
  buildSignedFriendRequestInboxEnvelope,
  deliverFriendRequestInboxToTarget,
} from './friendRequestDelivery';
import { fetchTargetUserProfile } from './friendRequestOutboxFetcher';

export const DEFAULT_PEERS_BOOTSTRAP_PENDING_KEY = 'default_peers_bootstrap_pending';
export const DEFAULT_PEERS_JSON_CONFIG_KEY = 'default_peers_json';

export interface DefaultPeersBootstrapResult {
  readonly status: 'skipped' | 'retry' | 'done';
  readonly follows_added: number;
  readonly friend_requests_created: number;
  readonly deliveries_acked: number;
  readonly errors: string[];
}

function emptyResult(status: DefaultPeersBootstrapResult['status']): DefaultPeersBootstrapResult {
  return { status, follows_added: 0, friend_requests_created: 0, deliveries_acked: 0, errors: [] };
}

async function readConfigValue(env: Env, key: string): Promise<string | null> {
  try {
    const row = await resolveIdentityDb(env)
      .prepare(`SELECT value FROM system_config WHERE key = ? LIMIT 1`)
      .bind(key)
      .first<{ value: string }>();
    return row?.value ?? null;
  } catch {
    return null;
  }
}

async function writeConfigValue(env: Env, key: string, value: string): Promise<void> {
  await resolveIdentityDb(env)
    .prepare(
      `INSERT OR REPLACE INTO system_config (key, value, updated_at)
       VALUES (?, ?, ?)`,
    )
    .bind(key, value, nowISO())
    .run();
}

/**
 * 给本地节点写入一个默认关注（已存在则忽略）。
 * 先尝试拉取对方公开档案补 pubkey/昵称/头像；拉取失败时使用内置公开信息（pubkey 留空，后续验签路径再补）。
 */
async function ensureDefaultFollow(env: Env, peer: DefaultPeer): Promise<boolean> {
  let profile: Awaited<ReturnType<typeof fetchTargetUserProfile>> = null;
  try {
    profile = await fetchTargetUserProfile(peer.worker_b_url, peer.handle, env);
  } catch {
    profile = null;
  }
  const pubkey = (profile?.pubkey ?? '').trim().toLowerCase();
  const res = await resolveIdentityDb(env)
    .prepare(
      `INSERT OR IGNORE INTO follows
         (id, follower_node_url, followed_at,
          followed_handle, followed_display_name, followed_avatar_key, followed_worker_b_url, followed_pubkey)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULLIF(?, ''))`,
    )
    .bind(
      generateId('follow'),
      peer.worker_b_url,
      nowISO(),
      peer.handle,
      (profile?.display_name || peer.display_name) ?? '',
      profile?.avatar_key ?? '',
      peer.worker_b_url,
      pubkey,
    )
    .run();
  return (res.meta.changes ?? 0) > 0;
}

async function updateInboxStatus(
  env: Env,
  requestId: string,
  ok: boolean,
  errorCode: string,
): Promise<void> {
  const nowIso = nowISO();
  const contentDb = resolveContentDb(env);
  try {
    if (ok) {
      await contentDb
        .prepare(
          `UPDATE friend_requests
              SET inbox_status = 'acked', inbox_error = '', inbox_last_retry_at = '', updated_at = ?
            WHERE id = ?`,
        )
        .bind(nowIso, requestId)
        .run();
      return;
    }
    await contentDb
      .prepare(
        `UPDATE friend_requests
            SET inbox_status = 'pending_retry',
                inbox_error = ?,
                inbox_last_retry_at = ?,
                updated_at = ?
          WHERE id = ? AND status = 'pending'`,
      )
      .bind((errorCode || 'INBOX_DELIVERY_FAILED').slice(0, 64), nowIso, nowIso, requestId)
      .run();
  } catch {
    // fail-soft：投递结果记录失败不影响主流程；cron 重试仍会扫描 pending_retry
  }
}

async function sendDefaultFriendRequest(
  env: Env,
  peer: DefaultPeer,
  result: { friend_requests_created: number; deliveries_acked: number; errors: string[] },
): Promise<void> {
  const validation = await validateTarget(env, {
    target_node_url: peer.worker_b_url,
    target_handle: peer.handle,
    message: null,
    // 新节点已先写入关注；默认节点引导需要继续发起好友申请，普通站主入口不受影响。
    allowAlreadyFollowing: true,
  });
  if (!validation.ok) {
    result.errors.push(`${peer.handle}:validate:${validation.error_code}`);
    return;
  }

  const insert = await insertRequest(env, validation.data);
  if (!insert.ok) {
    // ALREADY_RESOLVED 视为已有 pending 请求（可能是上次 Cron 已创建）→ 不重复创建
    if (insert.error_code !== 'ALREADY_RESOLVED') {
      result.errors.push(`${peer.handle}:insert:${insert.error_code}`);
    }
    return;
  }
  result.friend_requests_created += 1;

  try {
    const ts = String(Math.floor(Date.now() / 1000));
    const nonce = randomNonceHex(16);
    const envelope = await buildSignedFriendRequestInboxEnvelope(env, {
      request_id: insert.data.id,
      origin: {
        node_url: validation.data.origin_node_url,
        handle: validation.data.origin_handle,
        display_name: validation.data.origin_display_name || undefined,
        avatar_key: validation.data.origin_avatar_key || undefined,
        pubkey: validation.data.origin_pubkey,
      },
      target: {
        node_url: validation.data.target_node_url,
        handle: validation.data.target_handle,
      },
      nonce,
      ts,
    });
    const delivered = await deliverFriendRequestInboxToTarget(
      env,
      validation.data.target_node_url,
      envelope,
    );
    if (delivered.ok) {
      result.deliveries_acked += 1;
      await updateInboxStatus(env, insert.data.id, true, '');
    } else {
      result.errors.push(`${peer.handle}:deliver:${delivered.error_code}`);
      await updateInboxStatus(env, insert.data.id, false, delivered.error_code);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    result.errors.push(`${peer.handle}:deliver_exception:${message.slice(0, 120)}`);
    await updateInboxStatus(env, insert.data.id, false, 'INBOX_DELIVERY_EXCEPTION');
  }
}

export async function runDefaultPeersBootstrap(env: Env): Promise<DefaultPeersBootstrapResult> {
  const skipped = emptyResult('skipped');
  try {
    const pending = await readConfigValue(env, DEFAULT_PEERS_BOOTSTRAP_PENDING_KEY);
    if (pending !== 'true') return skipped;

    const identityDb = resolveIdentityDb(env);
    const localUser = await identityDb
      .prepare(
        `SELECT handle, display_name, avatar_key, pubkey, worker_b_url FROM users LIMIT 1`,
      )
      .first<{
        handle: string;
        display_name: string;
        avatar_key: string | null;
        pubkey: string;
        worker_b_url: string;
      }>();
    const localHandle = (localUser?.handle ?? '').trim();
    const localPubkey = (localUser?.pubkey ?? '').trim();
    const localWorkerBUrl = (localUser?.worker_b_url ?? '').trim();
    // 站主尚未完成注册 → 保留 pending，等待注册完成后再引导
    if (!localHandle || localPubkey.length !== 64 || !localWorkerBUrl) {
      return emptyResult('retry');
    }

    // 默认节点列表由部署脚本 ensure-default-peers 写入 D1（源码不携带真实节点字面量）
    const peers = parseDefaultPeersJson(await readConfigValue(env, DEFAULT_PEERS_JSON_CONFIG_KEY));
    if (peers.length === 0) {
      return emptyResult('retry');
    }

    const localAliases = await resolveLocalNodeUrlAliases(env);
    const result = {
      follows_added: 0,
      friend_requests_created: 0,
      deliveries_acked: 0,
      errors: [] as string[],
    };

    for (const peer of peers) {
      // 跳过本节点自身（避免部署到默认节点时关注自己）
      if (isLocalNodeUrlMatch(peer.worker_b_url, localAliases)) continue;

      try {
        if (await ensureDefaultFollow(env, peer)) {
          result.follows_added += 1;
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        result.errors.push(`${peer.handle}:follow:${message.slice(0, 120)}`);
      }

      try {
        await sendDefaultFriendRequest(env, peer, result);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        result.errors.push(`${peer.handle}:friend:${message.slice(0, 120)}`);
      }
    }

    // 标记完成：之后用户取关/删好友不会被重新加回
    await writeConfigValue(env, DEFAULT_PEERS_BOOTSTRAP_PENDING_KEY, 'false');
    if (result.errors.length > 0) {
      console.warn('[defaultPeersBootstrap] 完成但有部分失败', {
        follows_added: result.follows_added,
        friend_requests_created: result.friend_requests_created,
        deliveries_acked: result.deliveries_acked,
        errors: result.errors,
      });
    }
    return { status: 'done', ...result };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.warn('[defaultPeersBootstrap] 执行异常（保留 pending 下次重试）', message);
    const failed = emptyResult('retry');
    return { ...failed, errors: [message.slice(0, 120)] };
  }
}
