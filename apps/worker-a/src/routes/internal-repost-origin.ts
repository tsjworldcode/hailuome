/**
 * REPOST-ORIGIN-PROXY-1：转发原帖只读代理内部端点（仅 Worker B Service Binding + HMAC v2）。
 *
 * Worker B 公开 `GET /repost-origin` 校验粉丝 Token 后转发本端点；
 * 跨节点原帖由 Worker A 在服务端带 Token 抓取，避免浏览器直连远端 Worker B 触发 CORS 403。
 */
import { Hono } from 'hono';
import { verifyRequest } from '@hailuo/shared-crypto';
import {
  RepostPrecheckError,
  resolveRepostOriginPost,
  validateRepostOriginNodeUrl,
  validateRepostOriginPostId,
} from '../lib/repostOrigin';
import type { Env, AppVariables } from '../env';

type AppEnv = { Bindings: Env; Variables: AppVariables };

export const internalRepostOriginApp = new Hono<AppEnv>();

/** 校验 GET 请求的 hmac-v2 头（签名覆盖完整 path + query） */
async function verifyInternalGet(c: {
  env: Env;
  req: { header: (name: string) => string | undefined; url: string };
}): Promise<boolean> {
  const configured = c.env.INTERNAL_FORWARD_SECRET;
  if (!configured) return false;
  const marker = c.req.header('X-Internal-Forward') ?? '';
  const timestamp = c.req.header('X-Timestamp') ?? '';
  const nonce = c.req.header('X-Nonce') ?? '';
  const signature = c.req.header('X-Signature') ?? '';
  if (marker !== 'hmac-v2' || !timestamp || !nonce || !signature) return false;
  const url = new URL(c.req.url);
  return verifyRequest(
    { method: 'GET', path: `${url.pathname}${url.search}` },
    '',
    { timestamp, nonce, signature },
    configured,
  );
}

internalRepostOriginApp.get('/repost-origin', async (c) => {
  if (!(await verifyInternalGet(c))) {
    return c.json(
      { ok: false, error_code: 'INTERNAL_FORWARD_REJECTED', message: '内部转发头验证失败' },
      401,
    );
  }

  const url = new URL(c.req.url);
  const urlCheck = validateRepostOriginNodeUrl(url.searchParams.get('node_url'), c.env);
  if (!urlCheck.ok) {
    return c.json(
      { ok: false, error_code: urlCheck.error_code, message: urlCheck.message },
      400,
    );
  }
  const idCheck = validateRepostOriginPostId(url.searchParams.get('post_id'));
  if (!idCheck.ok) {
    return c.json(
      { ok: false, error_code: idCheck.error_code, message: idCheck.message },
      400,
    );
  }

  try {
    const data = await resolveRepostOriginPost(c.env, urlCheck.normalized, idCheck.postId);
    return c.json({ ok: true, data });
  } catch (err) {
    if (err instanceof RepostPrecheckError) {
      return c.json(
        { ok: false, error_code: err.errorCode, message: err.message },
        err.httpStatus as 400 | 403 | 404 | 502,
      );
    }
    console.error('[internal/repost-origin] 读取原帖异常', err);
    return c.json(
      { ok: false, error_code: 'REPOST_ORIGIN_UNREACHABLE', message: '读取原帖失败，请稍后再试' },
      502,
    );
  }
});
