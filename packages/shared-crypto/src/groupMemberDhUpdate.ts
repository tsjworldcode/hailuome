/**
 * 成员重新生成私信身份（X25519）后，把新的 member_dh_pubkey 同步给群主节点。
 * 信封由成员节点 Ed25519 私钥签名，群主用群成员表里的 member_pubkey 验签；
 * 群主据此重封当前 epoch 的群密钥包裹，避免旧身份包裹永久失效。
 */
import { signMessage, verifyMessage } from './ed25519';

export const GROUP_MEMBER_DH_UPDATE_KIND = 'GROUP_MEMBER_DH_UPDATE_V1' as const;
export const GROUP_MEMBER_DH_UPDATE_CLOCK_SKEW_MS = 5 * 60 * 1000;

export type GroupMemberDhUpdateUnsigned = {
  v: 1;
  kind: typeof GROUP_MEMBER_DH_UPDATE_KIND;
  group_id: string;
  member_worker_b_url: string;
  member_handle: string;
  member_dh_pubkey: string;
  timestamp: string;
  nonce: string;
};

export type GroupMemberDhUpdateEnvelope = GroupMemberDhUpdateUnsigned & { sig: string };

const GROUP_ID_RE = /^grp_[a-zA-Z0-9_-]{8,128}$/;
const HEX_64_RE = /^[0-9a-f]{64}$/;
const NONCE_RE = /^[0-9a-f]{32,64}$/;
const SIG_RE = /^[0-9a-f]{128}$/i;

/** 与快拉信封相同：校验原始字节，不在验签前 trim，防止规范化分叉。 */
export function parseGroupMemberDhUpdate(raw: unknown): GroupMemberDhUpdateEnvelope | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const e = raw as Record<string, unknown>;
  if (
    e.v !== 1 ||
    e.kind !== GROUP_MEMBER_DH_UPDATE_KIND ||
    typeof e.group_id !== 'string' ||
    !GROUP_ID_RE.test(e.group_id) ||
    typeof e.member_worker_b_url !== 'string' ||
    e.member_worker_b_url.length === 0 ||
    e.member_worker_b_url.length > 2048 ||
    /[\u0000-\u0020\u007f]/.test(e.member_worker_b_url) ||
    e.member_worker_b_url.endsWith('/') ||
    typeof e.member_handle !== 'string' ||
    e.member_handle.length === 0 ||
    e.member_handle.length > 64 ||
    /[\u0000-\u0020\u007f]/.test(e.member_handle) ||
    typeof e.member_dh_pubkey !== 'string' ||
    !HEX_64_RE.test(e.member_dh_pubkey) ||
    typeof e.timestamp !== 'string' ||
    typeof e.nonce !== 'string' ||
    !NONCE_RE.test(e.nonce) ||
    typeof e.sig !== 'string' ||
    !SIG_RE.test(e.sig)
  ) {
    return null;
  }
  const timestamp = Date.parse(e.timestamp);
  if (
    !Number.isFinite(timestamp) ||
    new Date(timestamp).toISOString() !== e.timestamp ||
    Math.abs(Date.now() - timestamp) > GROUP_MEMBER_DH_UPDATE_CLOCK_SKEW_MS
  ) {
    return null;
  }
  try {
    const url = new URL(e.member_worker_b_url);
    if (
      !['https:', 'http:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    ) {
      return null;
    }
  } catch {
    return null;
  }
  return {
    v: 1,
    kind: GROUP_MEMBER_DH_UPDATE_KIND,
    group_id: e.group_id,
    member_worker_b_url: e.member_worker_b_url,
    member_handle: e.member_handle,
    member_dh_pubkey: e.member_dh_pubkey,
    timestamp: e.timestamp,
    nonce: e.nonce,
    sig: e.sig,
  };
}

/** 固定域标签，防止其它协议的签名被挪用到 DH 更新。 */
export function buildGroupMemberDhUpdateSignatureInput(
  e: GroupMemberDhUpdateUnsigned,
): string {
  return [
    GROUP_MEMBER_DH_UPDATE_KIND,
    e.group_id,
    e.member_worker_b_url,
    e.member_handle,
    e.member_dh_pubkey,
    e.timestamp,
    e.nonce,
  ].join('\n');
}

export async function signGroupMemberDhUpdate(
  e: GroupMemberDhUpdateUnsigned,
  privateKeyHex: string,
): Promise<string> {
  return signMessage(buildGroupMemberDhUpdateSignatureInput(e), privateKeyHex);
}

export async function verifyGroupMemberDhUpdate(
  e: GroupMemberDhUpdateEnvelope,
  publicKeyHex: string,
): Promise<boolean> {
  return verifyMessage(buildGroupMemberDhUpdateSignatureInput(e), e.sig, publicKeyHex);
}
