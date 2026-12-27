/**
 * D1-STORAGE-ALERT-NODE-1：节点内部 D1 存储容量巡检与首页告警。
 *
 * 口径（Cloudflare D1 官方 limits）：
 *   - Workers Free：单库 500 MB，账号 D1 总存储 5 GB；
 *   - Workers Paid：单库 10 GB，账号 D1 总存储 1 TB。
 * 默认 Free + 80% 告警；可用 env D1_STORAGE_PLAN=paid 与
 * D1_STORAGE_ALERT_THRESHOLD（0~1，默认 0.80）覆盖。
 *
 * 读取每个 D1 的大小用 `SELECT 1 AS ok` 的结果 meta.size_after：
 *   - 不扫描业务表，rows_read = 0；
 *   - 不依赖 Cloudflare API Token，节点部署后自己就能运行；
 *   - 只记录/告警，不自动删除任何帖子。
 */
import type { Env } from '../env';
import { resolveIdentityDb } from '../db/bindings';

export const D1_STORAGE_ALERT_CONFIG_KEY = 'd1_storage_alert_state';
export const D1_STORAGE_ALERT_DEFAULT_THRESHOLD = 0.8;
export const D1_STORAGE_ALERT_STATE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export const D1_STORAGE_PLAN_LIMITS = {
  free: {
    perDbBytes: 500 * 1024 * 1024,
    accountBytes: 5 * 1024 * 1024 * 1024,
  },
  paid: {
    perDbBytes: 10 * 1024 * 1024 * 1024,
    accountBytes: 1024 * 1024 * 1024 * 1024,
  },
} as const;

export type D1StoragePlan = keyof typeof D1_STORAGE_PLAN_LIMITS;

export interface D1StorageDatabaseUsage {
  readonly binding: string;
  readonly size_bytes: number | null;
  readonly limit_bytes: number;
  readonly ratio: number | null;
  readonly alert: boolean;
}

export interface D1StorageAlertState {
  readonly schema_version: 1;
  readonly checked_at: string;
  readonly plan: D1StoragePlan;
  readonly threshold: number;
  readonly alert: boolean;
  readonly account_used_bytes: number;
  readonly account_limit_bytes: number;
  readonly account_ratio: number;
  readonly account_alert: boolean;
  readonly databases: readonly D1StorageDatabaseUsage[];
  readonly unknown_bindings: readonly string[];
}

export interface D1StorageSizeInput {
  readonly binding: string;
  readonly sizeBytes: number | null;
}

export interface D1StorageLimitsResolved {
  readonly plan: D1StoragePlan;
  readonly perDbBytes: number;
  readonly accountBytes: number;
  readonly threshold: number;
}

/** 解析套餐与阈值（env 可选；非法值回落 Free / 0.80）。 */
export function resolveD1StorageLimits(env: {
  D1_STORAGE_PLAN?: string;
  D1_STORAGE_ALERT_THRESHOLD?: string;
}): D1StorageLimitsResolved {
  const plan: D1StoragePlan =
    String(env.D1_STORAGE_PLAN ?? '').trim().toLowerCase() === 'paid' ? 'paid' : 'free';
  const limits = D1_STORAGE_PLAN_LIMITS[plan];
  const rawThreshold = Number(env.D1_STORAGE_ALERT_THRESHOLD);
  const threshold =
    Number.isFinite(rawThreshold) && rawThreshold > 0 && rawThreshold <= 1
      ? rawThreshold
      : D1_STORAGE_ALERT_DEFAULT_THRESHOLD;
  return {
    plan,
    perDbBytes: limits.perDbBytes,
    accountBytes: limits.accountBytes,
    threshold,
  };
}

/**
 * 纯函数：给定各 D1 binding 的字节数，计算节点内 80% 告警状态。
 * sizeBytes 为 null 表示该库大小读取失败（不参与合计，也不误报）。
 */
export function evaluateD1StorageAlert(
  inputs: readonly D1StorageSizeInput[],
  opts: {
    readonly plan: D1StoragePlan;
    readonly threshold: number;
    readonly checkedAt: string;
  },
): D1StorageAlertState {
  const limits = D1_STORAGE_PLAN_LIMITS[opts.plan];
  const databases: D1StorageDatabaseUsage[] = inputs.map((input) => {
    const size =
      input.sizeBytes != null && Number.isFinite(input.sizeBytes) && input.sizeBytes >= 0
        ? input.sizeBytes
        : null;
    const ratio = size === null ? null : size / limits.perDbBytes;
    return {
      binding: input.binding,
      size_bytes: size,
      limit_bytes: limits.perDbBytes,
      ratio,
      alert: ratio !== null && ratio >= opts.threshold,
    };
  });
  const totalBytes = databases.reduce((sum, db) => sum + (db.size_bytes ?? 0), 0);
  const accountRatio = totalBytes / limits.accountBytes;
  const accountAlert = accountRatio >= opts.threshold;
  const unknownBindings = databases.filter((db) => db.size_bytes === null).map((db) => db.binding);
  return {
    schema_version: 1,
    checked_at: opts.checkedAt,
    plan: opts.plan,
    threshold: opts.threshold,
    alert: accountAlert || databases.some((db) => db.alert),
    account_used_bytes: totalBytes,
    account_limit_bytes: limits.accountBytes,
    account_ratio: accountRatio,
    account_alert: accountAlert,
    databases,
    unknown_bindings: unknownBindings,
  };
}

function listBoundDatabases(env: Env): Array<{ binding: string; db: D1Database }> {
  const entries: Array<[string, D1Database | undefined]> = [
    ['IDENTITY_DB', env.IDENTITY_DB],
    ['GOVERNANCE_DB', env.GOVERNANCE_DB],
    ['CONTENT_DB', env.CONTENT_DB],
    ['MESSAGING_DB', env.MESSAGING_DB],
    ['MESSAGING_SHARD_1', env.MESSAGING_SHARD_1],
    ['DB_IMPORT', env.DB_IMPORT],
  ];
  const bound: Array<{ binding: string; db: D1Database }> = [];
  for (const [binding, db] of entries) {
    if (db) bound.push({ binding, db });
  }
  return bound;
}

/** 读取单个 D1 数据库当前 size_after；开销为一条 SELECT 1（不扫业务表）。 */
export async function measureD1DatabaseSize(db: D1Database): Promise<number | null> {
  try {
    const result = await db.prepare('SELECT 1 AS ok').all<{ ok: number }>();
    const meta = result.meta as { size_after?: unknown } | undefined;
    const size = Number(meta?.size_after);
    return Number.isFinite(size) && size >= 0 ? size : null;
  } catch (err) {
    console.warn('[d1-storage-alert] 读取 D1 size_after 失败', err);
    return null;
  }
}

export async function readD1StorageAlertState(env: Env): Promise<D1StorageAlertState | null> {
  try {
    const row = await resolveIdentityDb(env)
      .prepare(`SELECT value FROM system_config WHERE key = ? LIMIT 1`)
      .bind(D1_STORAGE_ALERT_CONFIG_KEY)
      .first<{ value: string }>();
    if (!row?.value) return null;
    const parsed = JSON.parse(row.value) as Partial<D1StorageAlertState>;
    if (
      parsed.schema_version !== 1 ||
      typeof parsed.checked_at !== 'string' ||
      typeof parsed.alert !== 'boolean' ||
      !Array.isArray(parsed.databases)
    ) {
      return null;
    }
    return parsed as D1StorageAlertState;
  } catch (err) {
    console.warn('[d1-storage-alert] 读取告警状态失败', err);
    return null;
  }
}

/**
 * 节点内巡检：一次读取所有绑定 D1 的 meta.size_after，写入 system_config，
 * 达到 80% 时打警告日志。供 Cron 与首页接口兜底调用。
 */
export async function runD1StorageAlertCheck(env: Env): Promise<D1StorageAlertState> {
  const limits = resolveD1StorageLimits(env);
  const bound = listBoundDatabases(env);
  const inputs: D1StorageSizeInput[] = await Promise.all(
    bound.map(async ({ binding, db }) => ({
      binding,
      sizeBytes: await measureD1DatabaseSize(db),
    })),
  );
  const checkedAt = new Date().toISOString();
  const state = evaluateD1StorageAlert(inputs, {
    plan: limits.plan,
    threshold: limits.threshold,
    checkedAt,
  });

  try {
    await resolveIdentityDb(env)
      .prepare(
        `INSERT OR REPLACE INTO system_config (key, value, updated_at) VALUES (?, ?, ?)`,
      )
      .bind(D1_STORAGE_ALERT_CONFIG_KEY, JSON.stringify(state), checkedAt)
      .run();
  } catch (err) {
    console.error('[d1-storage-alert] 写入 system_config 告警状态失败', err);
  }

  if (state.alert) {
    console.warn('[d1-storage-alert] D1 存储达到 80% 告警阈值', JSON.stringify(state));
  }
  return state;
}

/**
 * 首页读取入口：优先读 Cron 写入的状态；缺失或超过 24h 时当场补一次巡检。
 */
export async function getD1StorageAlertForHomepage(env: Env): Promise<D1StorageAlertState> {
  const stored = await readD1StorageAlertState(env);
  if (stored) {
    const checkedMs = Date.parse(stored.checked_at);
    if (Number.isFinite(checkedMs) && Date.now() - checkedMs <= D1_STORAGE_ALERT_STATE_MAX_AGE_MS) {
      return stored;
    }
  }
  return runD1StorageAlertCheck(env);
}
