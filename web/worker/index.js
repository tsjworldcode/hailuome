/**
 * P2W-M1-1：海螺节点 Web 原生 Worker 入口（Owner Gateway + Worker B 同源代理）。
 *
 * 由 web/functions/[[path]].js 迁移而来，保持相同行为：
 *   1. owner allowlist 路径 → Service Binding WORKER_A + HMAC v3；
 *   2. public Worker B 前缀 → Service Binding WORKER_B 优先，失败回落 STATE_KV/配置/公网；
 *   3. 未放行 /api|/auth → 403 JSON；
 *   4. 其他路径 → env.ASSETS.fetch(request) 静态资源。
 *
 * 安全红线：Worker A 只通过 Service Binding 访问，不暴露公网地址；不打印任何 token/secret。
 */
import deployConfig from './_worker-b-config.js';
import { isAllowedOwnerPath, isPublicWorkerBPath } from './_owner-allowlist.js';

/** 与 @hailuo/shared-types PUBLIC_WORKER_B_URL_KV_KEY 保持同值（Worker 入口不依赖 Pages Functions）。 */
const PUBLIC_WORKER_B_URL_KV_KEY = 'public:canonical_worker_b_url';
const PUBLIC_BASE_URL_CACHE_TTL_MS = 60_000;
const VIDEO_THUMB_ROUTE_RE = /^\/media\/thumb\/(youtube|vimeo|bilibili)\/([A-Za-z0-9_-]{1,32})$/;
// Bilibili 封面原图常见 0.5–1MB，放宽到 2MB（仍拒绝大文件/视频流）
const VIDEO_THUMB_MAX_BYTES = 2 * 1024 * 1024;
const VIDEO_ID_RES = {
  youtube: /^[A-Za-z0-9_-]{11}$/,
  vimeo: /^\d{1,12}$/,
  bilibili: /^(?:BV[0-9A-Za-z]{10}|av\d+)$/i,
};
const VIDEO_THUMB_IMAGE_HOSTS = {
  youtube: ['i.ytimg.com', 'ytimg.com'],
  vimeo: ['i.vimeocdn.com', 'vimeocdn.com'],
  bilibili: ['i0.hdslb.com', 'i1.hdslb.com', 'i2.hdslb.com', 'hdslb.com', 'biliimg.com'],
};

/** M7-30g-2：isolate 内缓存 KV/回落解析结果，换域后最多约 60s 旧代理。 */
let cachedPublicBase = { url: '', expiresAt: 0 };

function trimUrl(value) {
  return typeof value === 'string' ? value.trim().replace(/\/+$/, '') : '';
}

/**
 * 公开读代理目标：STATE_KV 镜像 → 构建期 deployConfig → Worker env。
 * 首次绑定 STATE_KV 前仍可靠构建期 URL；换域后以 KV 为准，免 redeploy Web。
 */
async function resolvePublicWorkerBTargetBase(env) {
  const now = Date.now();
  if (cachedPublicBase.url && now < cachedPublicBase.expiresAt) {
    return cachedPublicBase.url;
  }

  let fromKv = '';
  try {
    if (env?.STATE_KV?.get) {
      const raw = await env.STATE_KV.get(PUBLIC_WORKER_B_URL_KV_KEY);
      fromKv = trimUrl(raw);
    }
  } catch (err) {
    console.error('[web-gateway/public-proxy] STATE_KV 读取 canonical worker_b_url 失败', err);
  }

  const url =
    fromKv ||
    trimUrl(deployConfig?.worker_b_url) ||
    trimUrl(env?.PUBLIC_WORKER_B_URL) ||
    '';

  cachedPublicBase = { url, expiresAt: now + PUBLIC_BASE_URL_CACHE_TTL_MS };
  return url;
}

function errorJson(status, code, message) {
  return Response.json({ ok: false, error_code: code, message }, { status });
}

function bytesToHex(bytes) {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

function randomNonce() {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return bytesToHex(bytes);
}

/** M13-6：isolate 内复用 HMAC CryptoKey（对齐 shared-crypto keyCache 语义）。 */
const hmacKeyCache = new Map();

async function getHmacSigningKey(secret) {
  const cacheKey = `hmac-sha256:${secret}`;
  let promise = hmacKeyCache.get(cacheKey);
  if (promise) return promise;
  const encoder = new TextEncoder();
  promise = crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  hmacKeyCache.set(cacheKey, promise);
  promise.catch(() => {
    if (hmacKeyCache.get(cacheKey) === promise) {
      hmacKeyCache.delete(cacheKey);
    }
  });
  return promise;
}

async function signOwnerRequest({ method, pathWithQuery, bodyText, secret, clientIp = '' }) {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const nonce = randomNonce();
  const encoder = new TextEncoder();
  const key = await getHmacSigningKey(secret);
  // M7-30h-4：v3 绑 clientIp，Worker A 验签通过后才用于 login_attempts
  const input = `${method} ${pathWithQuery}\n${timestamp}:${nonce}:${bodyText}:${clientIp}`;
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(input));
  return {
    'X-Timestamp': timestamp,
    'X-Nonce': nonce,
    'X-Signature': bytesToHex(new Uint8Array(signature)),
  };
}

function copyOwnerHeaders(request) {
  const incoming = request.headers;
  const headers = new Headers();
  const contentType = incoming.get('Content-Type');
  const contentLength = incoming.get('Content-Length');
  const authorization = incoming.get('Authorization');
  const accept = incoming.get('Accept');
  // M34-4b：转发 UA，供站主会话解析系统族（否则会落成 unknown）
  const userAgent = incoming.get('User-Agent');
  // DM-10：私信媒体上传 PUT /api/messaging/media 依赖这两个头，丢失会导致 MESSAGING_MEDIA_MIME_REQUIRED。
  const plainMime = incoming.get('X-Hailuo-Plain-Mime');
  const mediaId = incoming.get('X-Hailuo-Media-Id');

  if (contentType) headers.set('Content-Type', contentType);
  // Owner Gateway 只保留 Worker A 需要的浏览器头，避免把公开代理内部头带入写层。
  if (contentLength) headers.set('Content-Length', contentLength);
  if (authorization) headers.set('Authorization', authorization);
  if (accept) headers.set('Accept', accept);
  if (userAgent) headers.set('User-Agent', userAgent);
  if (plainMime) headers.set('X-Hailuo-Plain-Mime', plainMime);
  if (mediaId) headers.set('X-Hailuo-Media-Id', mediaId);
  return headers;
}

function buildWorkerBRequest(request, targetBase) {
  const incoming = new URL(request.url);
  const target = new URL(`${incoming.pathname}${incoming.search}`, `${targetBase}/`);
  const headers = new Headers(request.headers);
  headers.set('X-Hailuo-Pages-Proxy', 'worker-b-public');

  return new Request(target.toString(), {
    method: request.method,
    headers,
    body: request.method === 'GET' || request.method === 'HEAD' ? undefined : request.body,
    redirect: 'manual',
  });
}

/** 公开读优先 Service Binding（避免 workers.dev 公网不可达）；回落公网 URL。 */
async function forwardToWorkerB(env, request, targetBase) {
  const incoming = new URL(request.url);
  const pathWithQuery = `${incoming.pathname}${incoming.search}`;
  const method = request.method.toUpperCase();
  const body = method === 'GET' || method === 'HEAD' ? undefined : request.body;

  if (env?.WORKER_B?.fetch) {
    const headers = new Headers(request.headers);
    headers.set('X-Hailuo-Pages-Proxy', 'worker-b-binding');
    try {
      return await env.WORKER_B.fetch(
        new Request(`https://worker-b.internal${pathWithQuery}`, {
          method,
          headers,
          body,
          redirect: 'manual',
        }),
      );
    } catch (err) {
      console.error('[web-gateway/public-proxy] WORKER_B Service Binding 失败，回落公网 fetch', err);
    }
  }

  if (!targetBase) {
    return errorJson(
      503,
      'PAGES_PROXY_NOT_CONFIGURED',
      '节点公开读代理未配置 Worker B 地址，请绑定 STATE_KV / WORKER_B 或重新部署 Web',
    );
  }
  return fetch(buildWorkerBRequest(request, targetBase));
}

/**
 * M7-36-h6a：Owner Gateway POST/PUT/PATCH 须预读 body 为 ArrayBuffer。
 * HMAC v3 签名材料与 WORKER_A.fetch 转发必须共用同一份字节，禁止直接透传 ReadableStream。
 */
async function readOwnerRequestBody(request, method) {
  if (method === 'GET' || method === 'HEAD') {
    return { bodyBytes: undefined, bodyText: '' };
  }
  try {
    const bodyBytes = await request.arrayBuffer();
    const bodyText = bodyBytes.byteLength > 0 ? new TextDecoder().decode(bodyBytes) : '';
    return { bodyBytes, bodyText };
  } catch (err) {
    console.error('[web-gateway/owner-gateway] failed to read request body', err);
    return { error: errorJson(400, 'INVALID_BODY', '请求体读取失败') };
  }
}

async function forwardToWorkerA(request, env, url, method) {
  if (!env?.WORKER_A) {
    return errorJson(
      503,
      'OWNER_GATEWAY_BINDING_MISSING',
      '站主通道未绑定 Worker A，请检查 Worker Web Gateway 的 Service Binding',
    );
  }
  if (!env?.INTERNAL_FORWARD_SECRET) {
    return errorJson(
      503,
      'INTERNAL_FORWARD_SECRET_MISSING',
      '站主通道缺少内部签名密钥，请检查 Worker Web Gateway 环境变量',
    );
  }

  const bodyRead = await readOwnerRequestBody(request, method);
  if (bodyRead.error) {
    return bodyRead.error;
  }
  const { bodyBytes, bodyText } = bodyRead;

  const pathWithQuery = `${url.pathname}${url.search}`;
  const clientIp = (request.headers.get('CF-Connecting-IP') ?? '').trim();
  const signedHeaders = await signOwnerRequest({
    method,
    pathWithQuery,
    bodyText,
    secret: env.INTERNAL_FORWARD_SECRET,
    clientIp,
  });
  const headers = copyOwnerHeaders(request);
  // M9-23/M9-24：Web 站主写层经 Service Binding 直达 Worker A，白名单来自 SSOT。
  headers.set('X-Hailuo-Pages-Proxy', 'owner-gateway');
  if (clientIp) headers.set('X-Hailuo-Client-Ip', clientIp);
  // M7-30k-3：v3 签名材料对应 hmac-v3 marker（Service Binding 内部转发仍用 hmac-v2）
  headers.set('X-Internal-Forward', 'hmac-v3');
  headers.set('X-Timestamp', signedHeaders['X-Timestamp']);
  headers.set('X-Nonce', signedHeaders['X-Nonce']);
  headers.set('X-Signature', signedHeaders['X-Signature']);

  try {
    return await env.WORKER_A.fetch(
      new Request(`https://worker-a.internal${pathWithQuery}`, {
        method,
        headers,
        body: bodyBytes,
        redirect: 'manual',
      }),
    );
  } catch (err) {
    console.error('[web-gateway/owner-gateway] Service Binding call failed', err);
    return errorJson(502, 'OWNER_GATEWAY_UPSTREAM_ERROR', '站主写层服务暂时不可达，请稍后再试');
  }
}

function isAllowedThumbImageUrl(raw, provider) {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return (VIDEO_THUMB_IMAGE_HOSTS[provider] || []).some((allowed) => host === allowed || host.endsWith(`.${allowed}`));
  } catch {
    return false;
  }
}

/** 按 provider 解析候选封面图地址：只访问固定平台域名，拒绝任意 URL / SSRF。 */
async function resolveVideoThumbSources(provider, videoId) {
  if (provider === 'youtube') {
    return [
      `https://i.ytimg.com/vi/${videoId}/maxresdefault.jpg`,
      `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
    ];
  }
  if (provider === 'vimeo') {
    const endpoint = `https://vimeo.com/api/oembed.json?url=${encodeURIComponent(`https://vimeo.com/${videoId}`)}`;
    const res = await fetch(endpoint, {
      headers: { Accept: 'application/json' },
      cf: { cacheEverything: true, cacheTtl: 86400 },
    });
    if (!res?.ok) return [];
    const data = await res.json().catch(() => null);
    const thumb = typeof data?.thumbnail_url === 'string' ? data.thumbnail_url : '';
    return isAllowedThumbImageUrl(thumb, 'vimeo') ? [thumb] : [];
  }
  if (provider === 'bilibili') {
    const isAv = videoId.toLowerCase().startsWith('av');
    const query = isAv ? `aid=${encodeURIComponent(videoId.slice(2))}` : `bvid=${encodeURIComponent(videoId)}`;
    const baseHeaders = {
      Accept: 'application/json, text/plain, */*',
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      Referer: `https://www.bilibili.com/video/${encodeURIComponent(videoId)}`,
    };
    const call = async (endpoint, cookie = '') => {
      try {
        const res = await fetch(endpoint, {
          headers: cookie ? { ...baseHeaders, Cookie: cookie } : baseHeaders,
          cf: { cacheEverything: true, cacheTtl: 86400 },
        });
        if (!res?.ok) return null;
        return await res.json().catch(() => null);
      } catch {
        return null;
      }
    };
    const extractPic = (data) => {
      const pic = data?.data?.pic ?? data?.data?.View?.pic;
      return typeof pic === 'string' ? pic.replace(/^http:\/\//i, 'https://') : '';
    };
    let data = await call(`https://api.bilibili.com/x/web-interface/view?${query}`);
    let pic = data?.code === 0 ? extractPic(data) : '';
    if (!pic) {
      // 风控 412 时补 buvid3/buvid4 设备 Cookie 再试，并尝试 view/detail 端点
      const spi = await call('https://api.bilibili.com/x/frontend/finger/spi');
      const b3 = typeof spi?.data?.b_3 === 'string' ? spi.data.b_3 : '';
      const b4 = typeof spi?.data?.b_4 === 'string' ? spi.data.b_4 : '';
      const cookie = b3 ? `buvid3=${b3}${b4 ? `; buvid4=${b4}` : ''}` : '';
      if (cookie) {
        data = await call(`https://api.bilibili.com/x/web-interface/view?${query}`, cookie);
        pic = data?.code === 0 ? extractPic(data) : '';
      }
      if (!pic) {
        data = await call(`https://api.bilibili.com/x/web-interface/view/detail?${query}`, cookie);
        pic = data?.code === 0 ? extractPic(data) : '';
      }
    }
    return isAllowedThumbImageUrl(pic, 'bilibili') ? [pic] : [];
  }
  return [];
}

async function fetchVideoThumbImage(source, provider) {
  try {
    const upstream = await fetch(source, {
      headers: { Accept: 'image/jpeg,image/*' },
      cf: { cacheEverything: true, cacheTtl: 86400 },
    });
    if (!upstream?.ok) return null;
    const finalUrl = upstream.url || source;
    if (!isAllowedThumbImageUrl(finalUrl, provider)) return null;
    const contentType = (upstream.headers.get('content-type') || '').toLowerCase();
    if (!contentType.startsWith('image/')) return null;
    const buffer = await upstream.arrayBuffer();
    if (buffer.byteLength === 0 || buffer.byteLength > VIDEO_THUMB_MAX_BYTES) return null;
    return {
      contentType: upstream.headers.get('content-type') || 'image/jpeg',
      buffer,
    };
  } catch (err) {
    console.error('[web-gateway/video-thumb] 拉取缩略图失败', err);
    return null;
  }
}

/**
 * 仅代理外部视频封面小图（不是视频流）：浏览器只访问节点同源路径，
 * 由 Worker 从固定平台域名拉取并缓存，避免看帖者直连 YouTube/Vimeo/Bilibili / 泄露 IP；
 * 中国大陆网络只要节点可达即可显示封面（节点侧取图）。
 */
async function serveVideoThumbnail(request, env, ctx, url) {
  void env;
  const method = request.method.toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') {
    return errorJson(405, 'METHOD_NOT_ALLOWED', '视频封面仅支持 GET/HEAD');
  }
  const match = url.pathname.match(VIDEO_THUMB_ROUTE_RE);
  if (!match || !VIDEO_ID_RES[match[1]]?.test(match[2])) {
    return errorJson(404, 'VIDEO_THUMBNAIL_NOT_FOUND', '不支持的视频封面路径');
  }
  const [, provider, videoId] = match;
  const cacheKey = new Request(`${url.origin}${url.pathname}`, { method: 'GET' });
  const cache = typeof caches !== 'undefined' && caches?.default ? caches.default : null;
  if (cache) {
    try {
      const hit = await cache.match(cacheKey);
      if (hit) return hit;
    } catch {
      /* 缓存不可用时继续回源 */
    }
  }
  let sources = [];
  try {
    sources = await resolveVideoThumbSources(provider, videoId);
  } catch (err) {
    console.error('[web-gateway/video-thumb] 解析封面地址失败', err);
  }
  for (const source of sources) {
    const image = await fetchVideoThumbImage(source, provider);
    if (!image) continue;
    const headers = new Headers({
      'Content-Type': image.contentType,
      'Cache-Control': 'public, max-age=604800, immutable',
      'X-Content-Type-Options': 'nosniff',
      'Content-Length': String(image.buffer.byteLength),
    });
    const response = new Response(method === 'HEAD' ? null : image.buffer, { status: 200, headers });
    if (cache && method === 'GET') {
      try {
        const putPromise = cache.put(cacheKey, response.clone());
        if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(putPromise);
        else await putPromise;
      } catch {
        /* 写缓存失败不影响返回 */
      }
    }
    return response;
  }
  return errorJson(404, 'VIDEO_THUMBNAIL_UNAVAILABLE', '视频封面暂时无法获取，请点击播放或打开原站');
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const method = request.method.toUpperCase();

    if (url.pathname.startsWith('/media/thumb/')) {
      return serveVideoThumbnail(request, env, ctx, url);
    }

    if (isAllowedOwnerPath(method, url.pathname)) {
      return forwardToWorkerA(request, env, url, method);
    }

    if (isPublicWorkerBPath(url.pathname)) {
      const targetBase = await resolvePublicWorkerBTargetBase(env);
      return forwardToWorkerB(env, request, targetBase);
    }

    // 中文注释：/api|/auth 形态但未进白名单时不要落到静态资源，否则前端把失败当成「点了没反应」
    if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/auth/')) {
      return errorJson(
        403,
        'OWNER_GATEWAY_PATH_DENIED',
        `站主网关未放行 ${method} ${url.pathname}，请检查 Owner Gateway allowlist`,
      );
    }

    if (!env?.ASSETS?.fetch) {
      return errorJson(500, 'ASSETS_BINDING_MISSING', 'Worker Web Gateway 缺少 ASSETS 绑定');
    }
    return env.ASSETS.fetch(request);
  },
};
