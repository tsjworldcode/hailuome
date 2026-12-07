/**
 * RTC-AUTO-TURN-1 · 部署时自动开通 Cloudflare Realtime TURN。
 *
 * 模型（对齐 Cloudflare 官方）：
 *   - 用节点自己的 Cloudflare API Token 创建 TURN Key
 *     `POST /accounts/{account_id}/calls/turn_keys`
 *   - 返回 `uid`（TURN_KEY_ID，可公开）与 `secret`（TURN_KEY_SECRET，仅服务端）
 *   - TURN_KEY_SECRET 只写入 Worker A secret / 本地 gitignored token 文件
 *   - 浏览器永远拿不到 Key secret，只会拿 Worker A 签发的短期凭据
 *
 * 幂等与降级：
 *   - 本地 token 文件已有 TURN_KEY_ID + TURN_KEY_SECRET → 复用，不新建
 *   - Token 缺 Realtime Admin（403/10000）或网络失败 → 返回 enabled=false，不阻塞部署
 *   - 任何日志都不打印 TURN_KEY_SECRET
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const TURN_KEY_ID_FIELD = 'TURN_KEY_ID';
export const TURN_KEY_SECRET_FIELD = 'TURN_KEY_SECRET';

const CF_API_BASE = 'https://api.cloudflare.com/client/v4';
const UPSTREAM_TIMEOUT_MS = 15_000;

/**
 * @typedef {object} EnsureTurnKeyResult
 * @property {boolean} enabled
 * @property {'reused'|'created'|'skipped'} status
 * @property {string} [keyId]
 * @property {string} [keySecret]
 * @property {string} [reason]
 */

/**
 * 确保 TURN Key 存在。
 *
 * @param {object} opts
 * @param {string} opts.accountId
 * @param {string} opts.apiToken 具备 Realtime Admin 的 Cloudflare API Token
 * @param {string} [opts.name] TURN Key 名称（默认 hailuo-turn）
 * @param {string} [opts.existingKeyId]
 * @param {string} [opts.existingKeySecret]
 * @param {typeof fetch} [opts.fetchImpl]
 * @returns {Promise<EnsureTurnKeyResult>}
 */
export async function ensureTurnKey(opts) {
  const accountId = String(opts.accountId || '').trim();
  const apiToken = String(opts.apiToken || '').trim();
  const name = String(opts.name || 'hailuo-turn').trim();
  const existingKeyId = String(opts.existingKeyId || '').trim();
  const existingKeySecret = String(opts.existingKeySecret || '').trim();

  if (existingKeyId && existingKeySecret) {
    return {
      enabled: true,
      status: 'reused',
      keyId: existingKeyId,
      keySecret: existingKeySecret,
    };
  }
  if (!accountId || !apiToken) {
    return { enabled: false, status: 'skipped', reason: '缺少 CLOUDFLARE_ACCOUNT_ID / CLOUDFLARE_API_TOKEN' };
  }

  const fetchImpl = opts.fetchImpl || fetch;
  const url = `${CF_API_BASE}/accounts/${encodeURIComponent(accountId)}/calls/turn_keys`;

  let res;
  try {
    res = await fetchImpl(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ name }),
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      redirect: 'manual',
    });
  } catch (err) {
    return {
      enabled: false,
      status: 'skipped',
      reason: `调用 Cloudflare TURN API 网络失败（${err instanceof Error ? err.name : 'unknown'}）`,
    };
  }

  let body = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }

  if (!res.ok || !body || body.success !== true) {
    const code = body?.errors?.[0]?.code;
    const message = body?.errors?.[0]?.message || `HTTP ${res.status}`;
    // 403/10000 = Token 未授予 Realtime Admin；按降级处理，不阻塞节点部署
    if (res.status === 401 || res.status === 403 || code === 10000) {
      return {
        enabled: false,
        status: 'skipped',
        reason: `Token 缺少 Realtime Admin 权限或未开通 Realtime（${message}）`,
      };
    }
    return {
      enabled: false,
      status: 'skipped',
      reason: `创建 TURN Key 失败：${message}`,
    };
  }

  const keyId = String(body.result?.uid || '').trim();
  const keySecret = String(body.result?.secret || '').trim();
  if (!keyId || !keySecret) {
    return { enabled: false, status: 'skipped', reason: 'Cloudflare 返回的 TURN Key 字段不完整' };
  }
  return { enabled: true, status: 'created', keyId, keySecret };
}

/**
 * 本地部署：读 token JSON → 确保 TURN Key → 写回 token JSON（gitignored）。
 *
 * @param {object} opts
 * @param {string} opts.tokenFile
 * @param {string} [opts.name]
 * @param {typeof fetch} [opts.fetchImpl]
 * @returns {Promise<EnsureTurnKeyResult>}
 */
export async function ensureTurnKeyForTokenFile(opts) {
  const tokenFile = path.resolve(opts.tokenFile);
  if (!fs.existsSync(tokenFile)) {
    return { enabled: false, status: 'skipped', reason: `token 文件不存在：${tokenFile}` };
  }
  let cfg;
  try {
    cfg = JSON.parse(fs.readFileSync(tokenFile, 'utf8'));
  } catch (err) {
    return { enabled: false, status: 'skipped', reason: `token 文件不是合法 JSON：${err?.message || err}` };
  }

  const result = await ensureTurnKey({
    accountId: cfg.CLOUDFLARE_ACCOUNT_ID,
    apiToken: cfg.CLOUDFLARE_API_TOKEN,
    name: opts.name,
    existingKeyId: cfg[TURN_KEY_ID_FIELD],
    existingKeySecret: cfg[TURN_KEY_SECRET_FIELD],
    fetchImpl: opts.fetchImpl,
  });

  if (result.enabled && result.keyId && result.keySecret) {
    cfg[TURN_KEY_ID_FIELD] = result.keyId;
    cfg[TURN_KEY_SECRET_FIELD] = result.keySecret;
    // 保持原文件风格：2 空格 + 末尾换行；权限交给 .gitignore / 文件系统
    fs.writeFileSync(tokenFile, `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');
  }
  return result;
}

/** CLI：node scripts/lib/ensure-turn-key.mjs --token-file <path> [--name hailuo-turn] */
async function mainCli() {
  const args = process.argv.slice(2);
  const getArg = (flag) => {
    const i = args.indexOf(flag);
    return i >= 0 && args[i + 1] ? args[i + 1] : '';
  };
  const tokenFile =
    getArg('--token-file') ||
    process.env.HAILUO_TOKEN_FILE ||
    path.join(process.cwd(), 'scripts', 'cloudflare-api-token.json');
  const name = getArg('--name') || process.env.HAILUO_TURN_KEY_NAME || 'hailuo-turn';

  const result = await ensureTurnKeyForTokenFile({ tokenFile, name });
  if (result.enabled) {
    console.log(
      `  ✓ Cloudflare TURN Key ${result.status === 'reused' ? '复用' : '创建'}成功（名称 ${name}）；已写回 token 文件，后续部署复用（New 模式会重置）`,
    );
  } else {
    console.log(
      `  ⚠ 自动 TURN 未开通：${result.reason || 'unknown'}；不阻塞部署，继续（通话回退 STUN/host）`,
    );
  }
  // 部署不因 TURN 失败而中断
  process.exit(0);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  mainCli().catch((err) => {
    console.error(`[ensure-turn-key] ${err?.message || err}`);
    process.exit(0);
  });
}
