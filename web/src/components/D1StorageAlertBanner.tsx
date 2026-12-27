/** @jsxImportSource preact */
/**
 * D1-STORAGE-ALERT-NODE-1：首页 D1 存储 80% 告警横幅。
 * 数据来自节点内 Worker A Cron 写入的 /api/local/d1-storage-alert；只提醒站主，不自动删帖。
 */
import type { VNode } from 'preact';
import { signal } from '@preact/signals';
import { useEffect } from 'preact/hooks';
import { createWorkerAClient, type D1StorageAlertState } from '../lib/workerA';
import { getOwnerJwt, getWorkerAUrl } from '../lib/auth';
import { initLanguage, t } from '../lib/i18n';

const storageAlertState = signal<D1StorageAlertState | null>(null);
let lastFetchedAt = 0;
const REFRESH_MS = 5 * 60 * 1000;

function formatStorageBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx += 1;
  }
  return `${value.toFixed(value >= 100 ? 0 : value >= 10 ? 1 : 2)} ${units[idx]}`;
}

interface AlertTarget {
  readonly target: string;
  readonly percent: string;
  readonly used: string;
  readonly limit: string;
}

function resolveAlertTarget(state: D1StorageAlertState): AlertTarget | null {
  if (state.account_alert) {
    return {
      target: t('d1StorageAlertAccountTarget'),
      percent: `${(state.account_ratio * 100).toFixed(1)}%`,
      used: formatStorageBytes(state.account_used_bytes),
      limit: formatStorageBytes(state.account_limit_bytes),
    };
  }
  const compact = state.databases
    .filter((db) => db.ratio !== null && db.size_bytes !== null)
    .slice()
    .sort((a, b) => (b.ratio ?? 0) - (a.ratio ?? 0));
  const db = compact.find((item) => item.alert) ?? compact[0];
  if (!db || db.ratio === null || db.size_bytes === null) return null;
  return {
    target: t('d1StorageAlertDbTarget', undefined, { binding: db.binding }),
    percent: `${(db.ratio * 100).toFixed(1)}%`,
    used: formatStorageBytes(db.size_bytes),
    limit: formatStorageBytes(db.limit_bytes),
  };
}

export function D1StorageAlertBanner(): VNode | null {
  useEffect(() => {
    initLanguage();
    if (lastFetchedAt && Date.now() - lastFetchedAt < REFRESH_MS) return;
    const baseUrl = getWorkerAUrl();
    const jwt = getOwnerJwt();
    if (!baseUrl || !jwt) return;
    const client = createWorkerAClient({
      baseUrl,
      getJwt: () => getOwnerJwt(),
    });
    void client
      .getD1StorageAlert()
      .then((state) => {
        storageAlertState.value = state;
        lastFetchedAt = Date.now();
      })
      .catch(() => {
        // fail-soft：告警接口失败不影响首页 Feed 阅读
      });
  }, []);

  const state = storageAlertState.value;
  if (!state?.alert) return null;
  const target = resolveAlertTarget(state);
  if (!target) return null;

  return (
    <aside
      data-ux="d1-storage-alert"
      role="alert"
      class="border-b border-amber-300 bg-amber-50/95 px-4 py-3 text-amber-950 dark:border-amber-500/40 dark:bg-amber-500/10 dark:text-amber-100"
    >
      <p class="text-sm font-semibold">{t('d1StorageAlertTitle')}</p>
      <p class="mt-0.5 text-xs leading-5">
        {t('d1StorageAlertBody', undefined, {
          target: target.target,
          percent: target.percent,
          used: target.used,
          limit: target.limit,
          threshold: `${Math.round(state.threshold * 100)}%`,
        })}
      </p>
    </aside>
  );
}
