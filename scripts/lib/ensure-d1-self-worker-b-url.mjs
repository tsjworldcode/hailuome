/**
 * M-WORKER-B-SELFHEAL-1 · 部署后自愈本节点的公开 Worker B 地址。
 *
 * 背景：`system_config.worker_b_url` / `users.worker_b_url` 是 M7-30g 公开基址
 * SSOT；历史上跨节点迁移/复用浏览器会话时，可能出现某节点 D1 仍指向另一个
 * `hailuo-worker-b-*.workers.dev` 的旧地址，导致前端读帖 CORS 失败。
 *
 * 安全边界：
 * - 只改「workers.dev 形态的旧节点地址」，不碰自定义域名；
 * - 目标地址由本次部署解析结果提供，不接受外部输入；
 * - 幂等：已经是目标地址时不产生写入。
 *
 * 失败不阻塞部署：返回结构化结果，由调用方打印告警。
 */

const D1_API_BASE = 'https://api.cloudflare.com/client/v4';
const UPSTREAM_TIMEOUT_MS = 10_000;

/** 只匹配 hailuo-worker-b-*.workers.dev 形态，避免误改自定义域名。 */
const STALE_WORKERS_DEV_LIKE = 'https://hailuo-worker-b-%.workers.dev%';

async function d1Query({ accountId, apiToken, databaseId, sql, params, fetchImpl }) {
  const url = `${D1_API_BASE}/accounts/${encodeURIComponent(accountId)}/d1/database/${encodeURIComponent(
    databaseId,
  )}/query`;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
  try {
    const res = await (fetchImpl || fetch)(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ sql, params }),
      signal: controller.signal,
      redirect: 'manual',
    });
    const body = await res.json().catch(() => null);
    if (!res.ok || !body || body.success !== true) {
      throw new Error(body?.errors?.[0]?.message || `HTTP ${res.status}`);
    }
    const first = Array.isArray(body.result) ? body.result[0] : body.result;
    return Number(first?.meta?.changes || 0);
  } finally {
    clearTimeout(timeoutId);
  }
}

/**
 * @param {object} opts
 * @param {string} opts.accountId
 * @param {string} opts.apiToken
 * @param {string} opts.databaseId IDENTITY_DB
 * @param {string} opts.workerBUrl 本次部署解析出的本节点 Worker B 地址
 * @param {typeof fetch} [opts.fetchImpl]
 * @returns {Promise<{systemUpdated:number, usersUpdated:number, skipped:boolean, reason?:string}>}
 */
export async function ensureSelfWorkerBUrl(opts) {
  const accountId = String(opts.accountId || '').trim();
  const apiToken = String(opts.apiToken || '').trim();
  const databaseId = String(opts.databaseId || '').trim();
  const workerBUrl = String(opts.workerBUrl || '').trim().replace(/\/+$/, '');

  if (!accountId || !apiToken || !databaseId || !workerBUrl) {
    return { systemUpdated: 0, usersUpdated: 0, skipped: true, reason: '缺少 account / token / IDENTITY_DB / worker_b_url' };
  }

  const nowIso = new Date().toISOString();
  const fetchImpl = opts.fetchImpl || fetch;

  // 只修正指向别的 workers.dev 节点的旧地址；已是目标地址则不写。
  const systemUpdated = await d1Query({
    accountId,
    apiToken,
    databaseId,
    sql:
      `UPDATE system_config SET value = ?, updated_at = ? ` +
      `WHERE key = 'worker_b_url' AND value <> ? AND value LIKE ?`,
    params: [workerBUrl, nowIso, workerBUrl, STALE_WORKERS_DEV_LIKE],
    fetchImpl,
  });

  const usersUpdated = await d1Query({
    accountId,
    apiToken,
    databaseId,
    sql:
      `UPDATE users SET worker_b_url = ? ` +
      `WHERE worker_b_url <> ? AND worker_b_url LIKE ?`,
    params: [workerBUrl, workerBUrl, STALE_WORKERS_DEV_LIKE],
    fetchImpl,
  });

  return { systemUpdated, usersUpdated, skipped: false };
}

export const __test = { STALE_WORKERS_DEV_LIKE };
