/**
 * RTC-AUTO-TURN-1：Cloudflare Realtime TURN 短期凭据。
 *
 * - 部署时自动创建 TURN Key；TURN_KEY_SECRET 只存 Worker A secret
 * - 浏览器只拿短期 username/credential，不接触 Key secret
 * - 模块内存缓存，不写 D1/KV；失败不阻断通话（前端回退 host/STUN）
 */
import type { Hono } from 'hono';
import type { LocalReadsAppEnv } from './app';

const TURN_CREDENTIALS_TTL_SECONDS = 3600;
/** 提前 5 分钟刷新，避免边界过期 */
const CACHE_SKEW_MS = 5 * 60 * 1000;
const UPSTREAM_TIMEOUT_MS = 8_000;

type IceServer = {
  urls: string | string[];
  username?: string;
  credential?: string;
};

type TurnCredentialsResponse = {
  enabled: boolean;
  iceServers: IceServer[];
  expires_at: string | null;
};

type CacheEntry = {
  keyId: string;
  iceServers: IceServer[];
  expiresAtMs: number;
};

/** 单 isolate 缓存；TURN Key 是节点级单例。 */
let cache: CacheEntry | null = null;

function normalizeIceServers(raw: unknown): IceServer[] {
  if (!Array.isArray(raw)) return [];
  const out: IceServer[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    const rawUrls = row.urls;
    const urls = Array.isArray(rawUrls)
      ? rawUrls.filter((u): u is string => typeof u === 'string')
      : typeof rawUrls === 'string'
        ? [rawUrls]
        : [];
    // 只接受 WebRTC ICE 协议，防止上游返回任意 URL 被塞进浏览器配置
    const safeUrls = urls
      .map((u) => u.trim())
      .filter((u) => /^(?:stuns?|turns?):/i.test(u));
    if (safeUrls.length === 0) continue;
    const server: IceServer = { urls: safeUrls };
    if (typeof row.username === 'string' && row.username) server.username = row.username;
    if (typeof row.credential === 'string' && row.credential) server.credential = row.credential;
    out.push(server);
  }
  return out;
}

function disabled(): TurnCredentialsResponse {
  return { enabled: false, iceServers: [], expires_at: null };
}

export function registerRtcTurnRoutes(app: Hono<LocalReadsAppEnv>): void {
  app.get('/rtc/turn-credentials', async (c) => {
    // 短期凭据只给当前站主；禁止中间层缓存，按 Authorization 区分
    c.header('Cache-Control', 'private, no-store');
    c.header('Vary', 'Authorization');
    const keyId = (c.env.TURN_KEY_ID ?? '').trim();
    const keySecret = (c.env.TURN_KEY_SECRET ?? '').trim();
    // 部署未开通 TURN：正常返回 enabled=false，让前端静默回退，不报错
    if (!keyId || !keySecret) {
      return c.json({ ok: true, data: disabled() });
    }

    if (cache && cache.keyId === keyId && cache.expiresAtMs > Date.now() + CACHE_SKEW_MS) {
      return c.json({
        ok: true,
        data: {
          enabled: true,
          iceServers: cache.iceServers,
          expires_at: new Date(cache.expiresAtMs).toISOString(),
        } satisfies TurnCredentialsResponse,
      });
    }

    const url = `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(
      keyId,
    )}/credentials/generate-ice-servers`;

    let upstream: Response;
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
    try {
      upstream = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${keySecret}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ ttl: TURN_CREDENTIALS_TTL_SECONDS }),
        signal: controller.signal,
        redirect: 'manual',
      });
    } catch (err) {
      console.error('[rtc/turn] upstream network failed', err instanceof Error ? err.name : 'unknown');
      return c.json(
        {
          ok: false,
          error_code: 'TURN_CREDENTIALS_FAILED',
          message: '自动 TURN 凭据获取失败，请稍后重试',
        },
        502,
      );
    } finally {
      clearTimeout(timeoutId);
    }

    if (!upstream.ok) {
      // 只记状态码，不打印 key / credential
      console.error('[rtc/turn] upstream rejected', upstream.status);
      return c.json(
        {
          ok: false,
          error_code: 'TURN_CREDENTIALS_FAILED',
          message: '自动 TURN 凭据获取失败，请稍后重试',
        },
        502,
      );
    }

    let body: unknown;
    try {
      body = await upstream.json();
    } catch {
      return c.json(
        {
          ok: false,
          error_code: 'TURN_CREDENTIALS_FAILED',
          message: '自动 TURN 凭据响应格式异常',
        },
        502,
      );
    }

    const iceServers = normalizeIceServers((body as { iceServers?: unknown } | null)?.iceServers);
    if (iceServers.length === 0) {
      console.error('[rtc/turn] upstream returned no usable iceServers');
      return c.json(
        {
          ok: false,
          error_code: 'TURN_CREDENTIALS_FAILED',
          message: '自动 TURN 凭据为空，请稍后重试',
        },
        502,
      );
    }

    const expiresAtMs = Date.now() + TURN_CREDENTIALS_TTL_SECONDS * 1000;
    cache = { keyId, iceServers, expiresAtMs };
    return c.json({
      ok: true,
      data: {
        enabled: true,
        iceServers,
        expires_at: new Date(expiresAtMs).toISOString(),
      } satisfies TurnCredentialsResponse,
    });
  });
}
