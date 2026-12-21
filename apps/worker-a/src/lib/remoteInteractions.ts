/**
 * REMOTE-INTERACTION-PROXY-1：跨节点互动服务端代理（点赞/取消点赞/回复/删除回复/互动摘要/回复列表）。
 *
 * 背景：远端 Worker B 在受保护读档下 CORS 只放行它自己的 Web Origin，浏览器直连远端
 * `/interactions/*` 会在 preflight 被 403，前端只能看到通用「服务暂时不可用」。
 * 链路：浏览器 → 当前节点 Pages/Worker B（本地粉丝 Token）→ Service Binding + HMAC v2
 * → 当前节点 Worker A（本模块）→ 远端 Worker B（带缓存的远端粉丝 Token）。
 *
 * 约束：
 * - 出站统一走 fetchOutboundPeer（SSRF 门禁 + redirect: manual + 超时 + 中性 UA）；
 * - 远端粉丝 Token 存 GOVERNANCE_DB `remote_follower_tokens`，24h 内复用，不写 KV；
 * - 401 时丢弃缓存重领一次；不把远端完整地址写日志。
 */
import type { Env } from '../env';
import { normalizeWorkerBOrigin } from '@hailuo/shared-utils';
import { fetchOutboundPeer, isManualRedirectStatus } from './fetchOutboundPeer';
import { buildReadMutualProofForOwner } from '../routes/read-mutual-proof';
import { resolveLocalPublicBaseUrl } from './localPublicBaseUrl';
import { resolveGovernanceDb, resolveIdentityDb } from '../db/bindings';
import { validateRepostOriginNodeUrl } from './repostOrigin';

const REMOTE_INTERACTION_TIMEOUT_MS = 8_000;
const REMOTE_TOKEN_SKEW_MS = 5 * 60_000;
const REMOTE_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

export type RemoteInteractionAction =
  | 'summary'
  | 'like'
  | 'unlike'
  | 'reply'
  | 'delete_reply'
  | 'list_replies';

export interface RemoteInteractionRequest {
  action: RemoteInteractionAction;
  /** 已通过 validateRemoteInteractionNodeUrl 规范化的远端 Worker B origin */
  targetNodeUrl: string;
  postId: string;
  replyId?: string;
  limit?: number;
  envelope?: unknown;
  content?: string;
}

export interface RemoteInteractionResult {
  status: number;
  body: string;
  contentType: string;
}

type NodeUrlCheck =
  | { ok: true; normalized: string }
  | { ok: false; error_code: string; message: string };

type TokenIssueResult =
  | { ok: true; token: string; expiresAt: string }
  | { ok: false; result: RemoteInteractionResult };

function jsonResult(status: number, payload: Record<string, unknown>): RemoteInteractionResult {
  return {
    status,
    body: JSON.stringify(payload),
    contentType: 'application/json; charset=utf-8',
  };
}

function jsonError(status: number, error_code: string, message: string): RemoteInteractionResult {
  return jsonResult(status, { ok: false, error_code, message });
}

function originOf(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return '';
  try {
    return new URL(trimmed).origin.toLowerCase();
  } catch {
    return trimmed.replace(/\/+$/, '').toLowerCase();
  }
}

/** 校验目标节点地址（复用 repost origin 的 SSRF / Worker A 红线检查，错误码改为互动语义）。 */
export function validateRemoteInteractionNodeUrl(raw: unknown, env: Env): NodeUrlCheck {
  const checked = validateRepostOriginNodeUrl(raw, env);
  if (checked.ok) return checked;
  if (checked.error_code === 'ORIGIN_NODE_URL_REQUIRED') {
    return { ok: false, error_code: 'TARGET_NODE_URL_REQUIRED', message: '目标节点地址不能为空' };
  }
  return { ok: false, error_code: 'TARGET_NODE_URL_INVALID', message: '目标节点地址须为允许的公开 https 地址' };
}

/** 帖子 ID / 回复 ID 只允许安全字符，避免路径污染。 */
export function validateRemoteInteractionId(raw: string | undefined): string | null {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (!value || !REMOTE_ID_PATTERN.test(value)) return null;
  return value;
}

async function isLocalTarget(env: Env, targetNodeUrl: string): Promise<boolean> {
  try {
    const local = await resolveLocalPublicBaseUrl(env);
    return Boolean(local) && originOf(local) === originOf(targetNodeUrl);
  } catch {
    return false;
  }
}

/** 读取站主身份（与 interaction-sign-api 的 sign-envelope 保持一致，确保 envelope actor 与 token sub 匹配）。 */
async function resolveOwnerActor(env: Env): Promise<{ handle: string; node_url: string } | null> {
  try {
    const row = await resolveIdentityDb(env)
      .prepare(`SELECT handle, worker_b_url FROM users LIMIT 1`)
      .first<{ handle?: string; worker_b_url?: string }>();
    const handle = typeof row?.handle === 'string' ? row.handle.trim() : '';
    const nodeUrl = typeof row?.worker_b_url === 'string' ? normalizeWorkerBOrigin(row.worker_b_url) : '';
    if (!handle || !nodeUrl) return null;
    return { handle, node_url: nodeUrl };
  } catch {
    return null;
  }
}

async function readCachedRemoteToken(env: Env, nodeUrl: string): Promise<string | null> {
  try {
    const row = await resolveGovernanceDb(env)
      .prepare(`SELECT token, expires_at FROM remote_follower_tokens WHERE node_url = ? LIMIT 1`)
      .bind(nodeUrl)
      .first<{ token?: string; expires_at?: string }>();
    if (!row?.token || !row.expires_at) return null;
    const expiresAt = Date.parse(row.expires_at);
    if (!Number.isFinite(expiresAt) || expiresAt - Date.now() <= REMOTE_TOKEN_SKEW_MS) return null;
    return row.token;
  } catch {
    return null;
  }
}

async function saveCachedRemoteToken(
  env: Env,
  nodeUrl: string,
  token: string,
  expiresAt: string,
): Promise<void> {
  try {
    await resolveGovernanceDb(env)
      .prepare(
        `INSERT INTO remote_follower_tokens (node_url, token, expires_at, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(node_url) DO UPDATE SET
           token = excluded.token,
           expires_at = excluded.expires_at,
           updated_at = excluded.updated_at`,
      )
      .bind(nodeUrl, token, expiresAt, new Date().toISOString())
      .run();
  } catch (err) {
    // 缓存失败不阻断互动；只是下次可能重新申领 token
    console.warn(
      '[remote-interactions] remote_follower_tokens 写入失败',
      err instanceof Error ? err.message : '',
    );
  }
}

async function dropCachedRemoteToken(env: Env, nodeUrl: string): Promise<void> {
  try {
    await resolveGovernanceDb(env)
      .prepare(`DELETE FROM remote_follower_tokens WHERE node_url = ?`)
      .bind(nodeUrl)
      .run();
  } catch {
    /* ignore */
  }
}

/** 清理已过期的远端粉丝 Token 缓存（挂现有 Cron 轮转 GC，不新增 Cron 槽位）。 */
export async function gcRemoteFollowerTokens(env: Env): Promise<number> {
  try {
    const result = await resolveGovernanceDb(env)
      .prepare(`DELETE FROM remote_follower_tokens WHERE expires_at < ?`)
      .bind(new Date().toISOString())
      .run();
    return result.meta.changes ?? 0;
  } catch {
    return 0;
  }
}

function parseUpstreamError(
  text: string,
  fallbackCode: string,
  fallbackMessage: string,
): { error_code: string; message: string } {
  try {
    const parsed = JSON.parse(text) as { error_code?: unknown; message?: unknown };
    const code =
      typeof parsed.error_code === 'string' && parsed.error_code.trim()
        ? parsed.error_code.trim()
        : fallbackCode;
    const message =
      typeof parsed.message === 'string' && parsed.message.trim()
        ? parsed.message.trim()
        : fallbackMessage;
    return { error_code: code, message };
  } catch {
    return { error_code: fallbackCode, message: fallbackMessage };
  }
}

type TokenFetchOutcome =
  | { kind: 'ok'; token: string; expiresAt: string }
  | { kind: 'response'; status: number; text: string }
  | { kind: 'network' };

async function requestFollowerTokenOnce(
  env: Env,
  base: string,
  actor: { handle: string; node_url: string },
  readMutualProof?: unknown,
): Promise<TokenFetchOutcome> {
  const payload: Record<string, unknown> = {
    follower_node_url: actor.node_url,
    follower_handle: actor.handle,
  };
  if (readMutualProof) payload.read_mutual_proof = readMutualProof;
  const out = await fetchOutboundPeer(env, `${base}/api/follower-tokens`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(payload),
    timeoutMs: REMOTE_INTERACTION_TIMEOUT_MS,
  });
  if (!out.ok) return { kind: 'network' };
  const res = out.response;
  if (isManualRedirectStatus(res.status)) return { kind: 'network' };
  const text = await res.text().catch(() => '');
  if (!res.ok) return { kind: 'response', status: res.status, text };
  try {
    const json = JSON.parse(text) as {
      ok?: boolean;
      data?: { token?: unknown; expires_at?: unknown };
    };
    const token = typeof json.data?.token === 'string' ? json.data.token : '';
    if (!json.ok || !token) return { kind: 'response', status: 502, text };
    const expiresAt =
      typeof json.data?.expires_at === 'string' && json.data.expires_at
        ? json.data.expires_at
        : new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    return { kind: 'ok', token, expiresAt };
  } catch {
    return { kind: 'response', status: 502, text };
  }
}

async function issueRemoteFollowerToken(
  env: Env,
  base: string,
  actor: { handle: string; node_url: string },
): Promise<TokenIssueResult> {
  let outcome = await requestFollowerTokenOnce(env, base, actor);
  if (outcome.kind === 'response' && outcome.status === 403) {
    const first = parseUpstreamError(
      outcome.text,
      'REMOTE_INTERACTION_TOKEN_FAILED',
      '无法获得对方节点互动授权',
    );
    if (first.error_code === 'NOT_MUTUAL_FOLLOW') {
      const proof = await buildReadMutualProofForOwner(env, base);
      if (!proof) {
        return {
          ok: false,
          result: jsonError(403, 'NOT_MUTUAL_FOLLOW', '未关注对方节点，无法申请互动授权'),
        };
      }
      outcome = await requestFollowerTokenOnce(env, base, actor, proof);
    } else {
      return {
        ok: false,
        result: jsonError(outcome.status, first.error_code, first.message),
      };
    }
  }
  if (outcome.kind === 'network') {
    return {
      ok: false,
      result: jsonError(502, 'REMOTE_INTERACTION_UNREACHABLE', '对方节点暂时不可用，请稍后再试'),
    };
  }
  if (outcome.kind === 'response') {
    const parsed = parseUpstreamError(
      outcome.text,
      'REMOTE_INTERACTION_TOKEN_FAILED',
      '无法获得对方节点互动授权',
    );
    const status = outcome.status >= 400 && outcome.status < 500 ? outcome.status : 502;
    return { ok: false, result: jsonError(status, parsed.error_code, parsed.message) };
  }
  return { ok: true, token: outcome.token, expiresAt: outcome.expiresAt };
}

async function getRemoteFollowerToken(
  env: Env,
  base: string,
  actor: { handle: string; node_url: string },
): Promise<TokenIssueResult> {
  const cached = await readCachedRemoteToken(env, base);
  if (cached) return { ok: true, token: cached, expiresAt: '' };
  const issued = await issueRemoteFollowerToken(env, base, actor);
  if (issued.ok) {
    await saveCachedRemoteToken(env, base, issued.token, issued.expiresAt);
  }
  return issued;
}

function buildRemoteActionRequest(
  req: RemoteInteractionRequest,
): { method: 'GET' | 'POST' | 'DELETE'; path: string; body?: string } | null {
  const postId = encodeURIComponent(req.postId);
  switch (req.action) {
    case 'like':
      return {
        method: 'POST',
        path: `/interactions/posts/${postId}/like`,
        body: JSON.stringify({ envelope: req.envelope }),
      };
    case 'unlike':
      return {
        method: 'DELETE',
        path: `/interactions/posts/${postId}/like`,
        body: JSON.stringify({ envelope: req.envelope }),
      };
    case 'reply':
      return {
        method: 'POST',
        path: `/interactions/posts/${postId}/replies`,
        body: JSON.stringify({ envelope: req.envelope, content: req.content ?? '' }),
      };
    case 'delete_reply': {
      const replyId = encodeURIComponent(req.replyId ?? '');
      return {
        method: 'DELETE',
        path: `/interactions/posts/${postId}/replies/${replyId}`,
        body: JSON.stringify({ envelope: req.envelope }),
      };
    }
    case 'summary':
      return {
        method: 'POST',
        path: `/interactions/posts/${postId}/summary`,
        body: '{}',
      };
    case 'list_replies': {
      const limit = Number.isFinite(req.limit) ? Math.min(Math.max(Number(req.limit), 1), 50) : 20;
      return {
        method: 'GET',
        path: `/interactions/posts/${postId}/replies?limit=${limit}`,
      };
    }
    default:
      return null;
  }
}

/** 服务端代理一次跨节点互动调用；返回远端状态码与 JSON 文本。 */
export async function forwardRemoteInteraction(
  env: Env,
  req: RemoteInteractionRequest,
): Promise<RemoteInteractionResult> {
  if (await isLocalTarget(env, req.targetNodeUrl)) {
    return jsonError(400, 'TARGET_NODE_URL_INVALID', '目标节点不能为本节点');
  }
  const built = buildRemoteActionRequest(req);
  if (!built) return jsonError(400, 'ACTION_INVALID', '互动操作无效');

  const actor = await resolveOwnerActor(env);
  if (!actor) return jsonError(503, 'OWNER_PROFILE_MISSING', '站主资料未初始化');

  let tokenResult = await getRemoteFollowerToken(env, req.targetNodeUrl, actor);
  if (!tokenResult.ok) return tokenResult.result;

  const doFetch = (bearer: string) =>
    fetchOutboundPeer(env, `${req.targetNodeUrl}${built.path}`, {
      method: built.method,
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${bearer}`,
        ...(built.body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: built.body,
      timeoutMs: REMOTE_INTERACTION_TIMEOUT_MS,
    });

  let out = await doFetch(tokenResult.token);
  if (!out.ok) {
    return jsonError(502, 'REMOTE_INTERACTION_UNREACHABLE', '对方节点暂时不可用，请稍后再试');
  }
  if (isManualRedirectStatus(out.response.status)) {
    return jsonError(502, 'REMOTE_INTERACTION_UNREACHABLE', '对方节点返回重定向，已拒绝');
  }

  // 缓存 token 过期/被吊销：丢弃后重新申领一次再重试
  if (out.response.status === 401) {
    await dropCachedRemoteToken(env, req.targetNodeUrl);
    const retried = await issueRemoteFollowerToken(env, req.targetNodeUrl, actor);
    if (retried.ok) {
      await saveCachedRemoteToken(env, req.targetNodeUrl, retried.token, retried.expiresAt);
      out = await doFetch(retried.token);
      if (!out.ok) {
        return jsonError(502, 'REMOTE_INTERACTION_UNREACHABLE', '对方节点暂时不可用，请稍后再试');
      }
      if (isManualRedirectStatus(out.response.status)) {
        return jsonError(502, 'REMOTE_INTERACTION_UNREACHABLE', '对方节点返回重定向，已拒绝');
      }
    }
  }

  const text = await out.response.text().catch(() => '');
  if (!text) {
    return jsonError(502, 'REMOTE_INTERACTION_UNREACHABLE', '对方节点响应异常，请稍后再试');
  }
  return {
    status: out.response.status,
    body: text,
    contentType: 'application/json; charset=utf-8',
  };
}

export type RemoteFollowerTokenLookup =
  | { ok: true; token: string }
  | { ok: false; status: number; error_code: string; message: string };

/**
 * 供跨节点媒体等其它服务端代理复用的远端粉丝 Token 获取：
 * 使用与互动代理相同的 D1 缓存、互粉证明与 401 重领逻辑；不把结果里的错误正文直接外泄。
 */
export async function getRemoteFollowerTokenForOwner(
  env: Env,
  nodeUrl: string,
  opts: { forceRefresh?: boolean } = {},
): Promise<RemoteFollowerTokenLookup> {
  const actor = await resolveOwnerActor(env);
  if (!actor) {
    return {
      ok: false,
      status: 503,
      error_code: 'OWNER_PROFILE_MISSING',
      message: '站主资料未初始化',
    };
  }
  if (opts.forceRefresh) await dropCachedRemoteToken(env, nodeUrl);
  const result = await getRemoteFollowerToken(env, nodeUrl, actor);
  if (result.ok) return { ok: true, token: result.token };
  let errorCode = 'REMOTE_INTERACTION_TOKEN_FAILED';
  let message = '无法获得对方节点授权';
  try {
    const parsed = JSON.parse(result.result.body) as { error_code?: unknown; message?: unknown };
    if (typeof parsed.error_code === 'string' && parsed.error_code.trim()) {
      errorCode = parsed.error_code.trim();
    }
    if (typeof parsed.message === 'string' && parsed.message.trim()) {
      message = parsed.message.trim();
    }
  } catch {
    /* keep defaults */
  }
  return { ok: false, status: result.result.status, error_code: errorCode, message };
}
