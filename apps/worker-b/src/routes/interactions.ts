/**
 * M9-19：Worker B 公开互动入口（跨节点签名 envelope 代理）。
 *
 * 写操作流程：
 *   1. 客户端先调本节点 Worker B `/interactions/sign-envelope` 获取签名 envelope
 *   2. 再调原帖节点 Worker B 写接口，携带 envelope + content（回复时）
 *   3. Worker B 校验粉丝 Token 与 envelope.actor 一致后，HMAC 转发 Worker A
 */
import { Hono } from 'hono';
import type { Context } from 'hono';
import type { InteractionEnvelope } from '@hailuo/shared-types';
import { signRequest } from '@hailuo/shared-crypto';
import {
  PUBLIC_PROFILE_KV_KEY,
  PUBLIC_WORKER_B_URL_KV_KEY,
  type PublicOwnerProfile,
} from '@hailuo/shared-types';
import type { Env } from '../env.d';
import type { FollowerTokenVars } from '../middleware/follower-token';
import {
  assertWorkerABinding,
  forwardJsonToWorkerA,
  readJsonBodyWithLimit,
} from '../lib/publicIngress';
import { passthroughResponse } from './follower-tokens';

type AppEnv = { Bindings: Env; Variables: FollowerTokenVars };
type InteractionContext = Context<AppEnv>;

/** SDH-5：互动写请求 body 上限（含 envelope + 回复 content） */
const MAX_INTERACTION_BODY_BYTES = 32 * 1024;

export const interactionsApp = new Hono<AppEnv>();

function stripTrailingSlash(value: string): string {
  return value.replace(/\/+$/, '');
}

function errorJson(c: InteractionContext, status: 400 | 403 | 429 | 502 | 503, code: string, message: string): Response {
  return c.json({ ok: false, error_code: code, message }, status);
}

async function forwardInteraction(
  c: InteractionContext,
  upstreamPath: string,
  body: Record<string, unknown>,
  method: 'POST' | 'DELETE' = 'POST',
): Promise<Response> {
  const bindingErr = assertWorkerABinding(c.env);
  if (bindingErr) {
    return errorJson(c, 503, 'WORKER_A_BINDING_MISSING', '互动服务暂不可用，请稍后再试');
  }
  return forwardJsonToWorkerA(c.env, { upstreamPath, method, body });
}

async function readInteractionJsonBody(
  c: InteractionContext,
): Promise<{ ok: true; body: Record<string, unknown> } | { ok: false; response: Response }> {
  const parsed = await readJsonBodyWithLimit(c.req.raw, MAX_INTERACTION_BODY_BYTES);
  if (!parsed.ok) {
    if (parsed.status === 413) {
      return {
        ok: false,
        response: errorJson(c, 400, 'INTERACTION_BODY_TOO_LARGE', '互动请求体超过大小限制'),
      };
    }
    return { ok: false, response: errorJson(c, 400, 'INVALID_BODY', '请求体必须为 JSON') };
  }
  return { ok: true, body: parsed.body };
}

async function readLocalWorkerBUrl(c: InteractionContext): Promise<string> {
  // M7-30g-4：优先专用 canonical key，再回落公开资料快照
  try {
    const canonical = await c.env.STATE_KV.get(PUBLIC_WORKER_B_URL_KV_KEY);
    if (typeof canonical === 'string' && canonical.trim()) {
      return stripTrailingSlash(canonical);
    }
  } catch {
    /* ignore */
  }
  const cached = await c.env.STATE_KV.get(PUBLIC_PROFILE_KV_KEY, 'json').catch(() => null) as PublicOwnerProfile | null;
  return cached?.worker_b_url ? stripTrailingSlash(cached.worker_b_url) : '';
}

/** 从粉丝 Token 构造互动 actor（handle + node_url）。 */
async function actorFromToken(c: InteractionContext) {
  const token = c.get('followerToken');
  if (!token) return null;

  let handle = typeof token.fan === 'string' ? token.fan.trim() : '';
  if (!handle) {
    const localUrl = await readLocalWorkerBUrl(c);
    const sub = stripTrailingSlash(token.sub);
    const cached = await c.env.STATE_KV.get(PUBLIC_PROFILE_KV_KEY, 'json').catch(() => null) as PublicOwnerProfile | null;
    if (localUrl && sub === localUrl && cached?.handle) {
      handle = cached.handle.trim();
    }
  }
  if (!handle) {
    console.warn('[interactions] 粉丝 Token 缺少 fan，无法确定互动者 handle');
    return null;
  }
  return {
    handle,
    node_url: stripTrailingSlash(token.sub),
  };
}

function assertEnvelopeActorMatchesToken(
  c: InteractionContext,
  envelope: InteractionEnvelope,
): Response | null {
  const token = c.get('followerToken');
  if (!token) return errorJson(c, 400, 'ACTOR_INVALID', '互动身份无效');
  const sub = stripTrailingSlash(token.sub);
  if (envelope.actor.node_url !== sub) {
    return errorJson(c, 403, 'ENVELOPE_ACTOR_MISMATCH', 'envelope actor 与粉丝 Token 不一致');
  }
  const fan = typeof token.fan === 'string' ? token.fan.trim() : '';
  if (fan && envelope.actor.handle !== fan) {
    return errorJson(c, 403, 'ENVELOPE_ACTOR_MISMATCH', 'envelope actor 与粉丝 Token 不一致');
  }
  return null;
}

/**
 * REMOTE-INTERACTION-PROXY-1：跨节点互动代理。
 * 浏览器先过本节点粉丝 Token 校验，再经 Service Binding + HMAC v2 转发本节点 Worker A，
 * 由 Worker A 在服务端带远端粉丝 Token 调远端 Worker B（避免远端 CORS preflight 403）。
 */
async function forwardRemoteInteraction(
  c: InteractionContext,
  opts: {
    suffix: string;
    method: 'GET' | 'POST' | 'DELETE';
    body?: Record<string, unknown>;
    includeLimit?: boolean;
  },
): Promise<Response> {
  const nodeUrl = (c.req.query('node_url') ?? '').trim();
  if (!nodeUrl || nodeUrl.length > 2048) {
    return errorJson(c, 400, 'INVALID_QUERY', '缺少或非法的目标节点地址');
  }
  const bindingErr = assertWorkerABinding(c.env);
  if (bindingErr) {
    return errorJson(c, 503, 'WORKER_A_BINDING_MISSING', '互动服务暂不可用，请稍后再试');
  }
  const postId = c.req.param('postId') ?? '';
  const qs = new URLSearchParams({ node_url: nodeUrl });
  if (opts.includeLimit) {
    const rawLimit = c.req.query('limit');
    if (rawLimit) {
      const n = parseInt(rawLimit, 10);
      if (Number.isFinite(n)) qs.set('limit', String(Math.min(Math.max(n, 1), 50)));
    }
  }
  const upstreamPath = `/interactions/remote/posts/${encodeURIComponent(postId)}${opts.suffix}?${qs.toString()}`;
  try {
    if (opts.method === 'GET') {
      const signedHeaders = await signRequest(
        { method: 'GET', path: upstreamPath },
        '',
        c.env.INTERNAL_FORWARD_SECRET!,
      );
      const upstream = await c.env.WORKER_A!.fetch(
        new Request(`https://worker-a.internal${upstreamPath}`, {
          method: 'GET',
          headers: {
            'X-Internal-Forward': 'hmac-v2',
            ...signedHeaders,
          },
        }),
      );
      return passthroughResponse(upstream);
    }
    return await forwardJsonToWorkerA(c.env, {
      upstreamPath,
      method: opts.method,
      body: opts.body ?? {},
    });
  } catch (err) {
    console.error('[worker-b/interactions] 跨节点互动代理失败', err);
    return errorJson(c, 502, 'UPSTREAM_ERROR', '互动服务暂时不可达，请稍后再试');
  }
}

interactionsApp.post('/remote/posts/:postId/like', async (c) => {
  const parsedBody = await readInteractionJsonBody(c);
  if (!parsedBody.ok) return parsedBody.response;
  const envelope = parsedBody.body.envelope as InteractionEnvelope | undefined;
  if (!envelope) return errorJson(c, 400, 'ENVELOPE_REQUIRED', '互动写操作需要签名 envelope');
  const mismatch = assertEnvelopeActorMatchesToken(c, envelope);
  if (mismatch) return mismatch;
  // 只转发白名单字段到本节点 Worker A，避免把任意请求体带到跨节点代理
  return forwardRemoteInteraction(c, { suffix: '/like', method: 'POST', body: { envelope } });
});

interactionsApp.delete('/remote/posts/:postId/like', async (c) => {
  const parsedBody = await readInteractionJsonBody(c);
  if (!parsedBody.ok) return parsedBody.response;
  const envelope = parsedBody.body.envelope as InteractionEnvelope | undefined;
  if (!envelope) return errorJson(c, 400, 'ENVELOPE_REQUIRED', '互动写操作需要签名 envelope');
  const mismatch = assertEnvelopeActorMatchesToken(c, envelope);
  if (mismatch) return mismatch;
  return forwardRemoteInteraction(c, { suffix: '/like', method: 'DELETE', body: { envelope } });
});

interactionsApp.post('/remote/posts/:postId/replies', async (c) => {
  const parsedBody = await readInteractionJsonBody(c);
  if (!parsedBody.ok) return parsedBody.response;
  const envelope = parsedBody.body.envelope as InteractionEnvelope | undefined;
  if (!envelope) return errorJson(c, 400, 'ENVELOPE_REQUIRED', '互动写操作需要签名 envelope');
  const mismatch = assertEnvelopeActorMatchesToken(c, envelope);
  if (mismatch) return mismatch;
  const content = parsedBody.body.content;
  return forwardRemoteInteraction(c, {
    suffix: '/replies',
    method: 'POST',
    body: { envelope, ...(typeof content === 'string' ? { content } : {}) },
  });
});

interactionsApp.delete('/remote/posts/:postId/replies/:replyId', async (c) => {
  const parsedBody = await readInteractionJsonBody(c);
  if (!parsedBody.ok) return parsedBody.response;
  const envelope = parsedBody.body.envelope as InteractionEnvelope | undefined;
  if (!envelope) return errorJson(c, 400, 'ENVELOPE_REQUIRED', '互动写操作需要签名 envelope');
  const mismatch = assertEnvelopeActorMatchesToken(c, envelope);
  if (mismatch) return mismatch;
  return forwardRemoteInteraction(c, {
    suffix: `/replies/${encodeURIComponent(c.req.param('replyId'))}`,
    method: 'DELETE',
    body: { envelope },
  });
});

interactionsApp.post('/remote/posts/:postId/summary', (c) =>
  forwardRemoteInteraction(c, { suffix: '/summary', method: 'POST', body: {} }),
);

interactionsApp.get('/remote/posts/:postId/replies', (c) =>
  forwardRemoteInteraction(c, {
    suffix: '/replies',
    method: 'GET',
    includeLimit: true,
  }),
);

interactionsApp.post('/posts/:postId/like', async (c) => {
  const actor = await actorFromToken(c);
  if (!actor) return errorJson(c, 400, 'ACTOR_INVALID', '互动身份无效');

  const parsedBody = await readInteractionJsonBody(c);
  if (!parsedBody.ok) return parsedBody.response;
  const body = parsedBody.body;

  const envelope = body.envelope as InteractionEnvelope | undefined;
  if (!envelope) {
    return errorJson(c, 400, 'ENVELOPE_REQUIRED', '互动写操作需要签名 envelope');
  }
  const mismatch = assertEnvelopeActorMatchesToken(c, envelope);
  if (mismatch) return mismatch;

  return forwardInteraction(c, `/interactions/posts/${encodeURIComponent(c.req.param('postId'))}/like`, { envelope });
});

interactionsApp.delete('/posts/:postId/like', async (c) => {
  const actor = await actorFromToken(c);
  if (!actor) return errorJson(c, 400, 'ACTOR_INVALID', '互动身份无效');

  const parsedBody = await readInteractionJsonBody(c);
  if (!parsedBody.ok) return parsedBody.response;
  const body = parsedBody.body;

  const envelope = body.envelope as InteractionEnvelope | undefined;
  if (!envelope) {
    return errorJson(c, 400, 'ENVELOPE_REQUIRED', '互动写操作需要签名 envelope');
  }
  const mismatch = assertEnvelopeActorMatchesToken(c, envelope);
  if (mismatch) return mismatch;

  return forwardInteraction(
    c,
    `/interactions/posts/${encodeURIComponent(c.req.param('postId'))}/like`,
    { envelope },
    'DELETE',
  );
});

interactionsApp.post('/posts/:postId/replies', async (c) => {
  const actor = await actorFromToken(c);
  if (!actor) return errorJson(c, 400, 'ACTOR_INVALID', '互动身份无效');

  const parsedBody = await readInteractionJsonBody(c);
  if (!parsedBody.ok) return parsedBody.response;
  const body = parsedBody.body;

  const envelope = body.envelope as InteractionEnvelope | undefined;
  if (!envelope) {
    return errorJson(c, 400, 'ENVELOPE_REQUIRED', '互动写操作需要签名 envelope');
  }
  const mismatch = assertEnvelopeActorMatchesToken(c, envelope);
  if (mismatch) return mismatch;

  return forwardInteraction(c, `/interactions/posts/${encodeURIComponent(c.req.param('postId'))}/replies`, {
    envelope,
    content: body.content,
  });
});

interactionsApp.delete('/posts/:postId/replies/:replyId', async (c) => {
  const actor = await actorFromToken(c);
  if (!actor) return errorJson(c, 400, 'ACTOR_INVALID', '互动身份无效');

  const parsedBody = await readInteractionJsonBody(c);
  if (!parsedBody.ok) return parsedBody.response;
  const body = parsedBody.body;

  const envelope = body.envelope as InteractionEnvelope | undefined;
  if (!envelope) {
    return errorJson(c, 400, 'ENVELOPE_REQUIRED', '互动写操作需要签名 envelope');
  }
  const mismatch = assertEnvelopeActorMatchesToken(c, envelope);
  if (mismatch) return mismatch;

  return forwardInteraction(
    c,
    `/interactions/posts/${encodeURIComponent(c.req.param('postId'))}/replies/${encodeURIComponent(c.req.param('replyId'))}`,
    { envelope },
    'DELETE',
  );
});

interactionsApp.post('/posts/:postId/summary', async (c) => {
  const actor = await actorFromToken(c);
  return forwardInteraction(c, `/interactions/posts/${encodeURIComponent(c.req.param('postId'))}/summary`, {
    actor,
  });
});

interactionsApp.get('/posts/:postId/replies', async (c) => {
  if (!c.env.WORKER_A || !c.env.INTERNAL_FORWARD_SECRET) {
    return errorJson(c, 503, 'WORKER_A_BINDING_MISSING', '互动服务暂不可用，请稍后再试');
  }
  const limit = c.req.query('limit');
  const upstreamPath =
    `/interactions/posts/${encodeURIComponent(c.req.param('postId'))}/replies` +
    (limit ? `?limit=${encodeURIComponent(limit)}` : '');
  const signedHeaders = await signRequest(
    { method: 'GET', path: upstreamPath },
    '',
    c.env.INTERNAL_FORWARD_SECRET,
  );
  const upstream = await c.env.WORKER_A.fetch(
    new Request(`https://worker-a.internal${upstreamPath}`, {
      method: 'GET',
      headers: {
        'X-Internal-Forward': 'hmac-v2',
        ...signedHeaders,
      },
    }),
  );
  return passthroughResponse(upstream);
});
