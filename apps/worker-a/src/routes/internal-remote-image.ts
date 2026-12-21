/**
 * REMOTE-IMAGE-PROXY-1：跨节点图片只读代理内部端点（仅 Worker B Service Binding + HMAC v2）。
 *
 * Worker B `GET /img/remote:<b64(origin)>.<b64(key)>` 校验本地票据/Token 后转发本端点；
 * Worker A 在服务端带缓存的远端粉丝 Token 调远端 Worker B `/img/:key`，避免浏览器跨域取图失败。
 */
import { Hono } from 'hono';
import { verifyRequest } from '@hailuo/shared-crypto';
import { isRemoteImageStorageKey } from '@hailuo/shared-utils';
import { validateRepostOriginNodeUrl } from '../lib/repostOrigin';
import { getRemoteFollowerTokenForOwner } from '../lib/remoteInteractions';
import { resolveLocalPublicBaseUrl } from '../lib/localPublicBaseUrl';
import { fetchOutboundPeer, isManualRedirectStatus } from '../lib/fetchOutboundPeer';
import type { Env, AppVariables } from '../env';

type AppEnv = { Bindings: Env; Variables: AppVariables };

const REMOTE_IMAGE_TIMEOUT_MS = 10_000;
const MAX_REMOTE_IMAGE_BYTES = 8 * 1024 * 1024;

export const internalRemoteImageApp = new Hono<AppEnv>();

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

function originOf(value: string): string {
  try {
    return new URL(value).origin.toLowerCase();
  } catch {
    return '';
  }
}

internalRemoteImageApp.get('/remote-image', async (c) => {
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
  const storageKey = (url.searchParams.get('key') ?? '').trim();
  if (!isRemoteImageStorageKey(storageKey)) {
    return c.json(
      { ok: false, error_code: 'REMOTE_IMAGE_KEY_INVALID', message: '图片 key 格式无效' },
      400,
    );
  }
  const localBase = await resolveLocalPublicBaseUrl(c.env).catch(() => '');
  if (localBase && originOf(localBase) === originOf(urlCheck.normalized)) {
    return c.json(
      { ok: false, error_code: 'TARGET_NODE_URL_INVALID', message: '目标节点不能为本节点' },
      400,
    );
  }

  const remoteImgUrl = `${urlCheck.normalized}/img/${encodeURIComponent(storageKey)}`;
  const fetchRemoteImage = (token?: string) =>
    fetchOutboundPeer(c.env, remoteImgUrl, {
      method: 'GET',
      headers: {
        Accept: 'image/*',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      timeoutMs: REMOTE_IMAGE_TIMEOUT_MS,
    });

  let token: string | undefined;
  const tokenLookup = await getRemoteFollowerTokenForOwner(c.env, urlCheck.normalized);
  if (tokenLookup.ok) token = tokenLookup.token;

  let out = await fetchRemoteImage(token);
  if (!out.ok) {
    return c.json(
      { ok: false, error_code: 'REMOTE_IMAGE_UNREACHABLE', message: '图片暂时不可用' },
      502,
    );
  }
  if (isManualRedirectStatus(out.response.status)) {
    try {
      await out.response.body?.cancel();
    } catch {
      /* ignore */
    }
    return c.json(
      { ok: false, error_code: 'REMOTE_IMAGE_UNREACHABLE', message: '图片节点返回重定向，已拒绝' },
      502,
    );
  }

  // 缓存 Token 过期/被吊销：强制刷新后重试一次
  if (out.response.status === 401 && token) {
    try {
      await out.response.body?.cancel();
    } catch {
      /* ignore */
    }
    const refreshed = await getRemoteFollowerTokenForOwner(c.env, urlCheck.normalized, {
      forceRefresh: true,
    });
    if (refreshed.ok) {
      out = await fetchRemoteImage(refreshed.token);
      if (!out.ok) {
        return c.json(
          { ok: false, error_code: 'REMOTE_IMAGE_UNREACHABLE', message: '图片暂时不可用' },
          502,
        );
      }
      if (isManualRedirectStatus(out.response.status)) {
        try {
          await out.response.body?.cancel();
        } catch {
          /* ignore */
        }
        return c.json(
          { ok: false, error_code: 'REMOTE_IMAGE_UNREACHABLE', message: '图片节点返回重定向，已拒绝' },
          502,
        );
      }
    }
  }

  if (out.response.status === 403 || out.response.status === 404) {
    try {
      await out.response.body?.cancel();
    } catch {
      /* ignore */
    }
    return c.json(
      { ok: false, error_code: 'IMAGE_NOT_FOUND', message: '图片不存在' },
      404,
    );
  }
  if (!out.response.ok) {
    try {
      await out.response.body?.cancel();
    } catch {
      /* ignore */
    }
    return c.json(
      { ok: false, error_code: 'REMOTE_IMAGE_UNREACHABLE', message: '图片暂时不可用' },
      502,
    );
  }

  const contentType = (out.response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
  if (!contentType.startsWith('image/')) {
    try {
      await out.response.body?.cancel();
    } catch {
      /* ignore */
    }
    return c.json(
      { ok: false, error_code: 'REMOTE_IMAGE_UNREACHABLE', message: '远端返回的不是图片' },
      502,
    );
  }
  const declaredLength = Number(out.response.headers.get('content-length') ?? '0');
  if (Number.isFinite(declaredLength) && declaredLength > MAX_REMOTE_IMAGE_BYTES) {
    try {
      await out.response.body?.cancel();
    } catch {
      /* ignore */
    }
    return c.json(
      { ok: false, error_code: 'REMOTE_IMAGE_TOO_LARGE', message: '图片过大' },
      502,
    );
  }
  const bytes = await out.response.arrayBuffer().catch(() => null);
  if (!bytes || bytes.byteLength === 0 || bytes.byteLength > MAX_REMOTE_IMAGE_BYTES) {
    return c.json(
      { ok: false, error_code: 'REMOTE_IMAGE_UNREACHABLE', message: '图片读取失败' },
      502,
    );
  }
  return new Response(bytes, {
    status: 200,
    headers: {
      'Content-Type': contentType,
      'Cache-Control': 'no-store',
    },
  });
});
