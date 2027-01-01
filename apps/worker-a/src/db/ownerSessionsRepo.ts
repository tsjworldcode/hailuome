/**
 * PRIVACY-LOGIN-RECORD-OFF-1：站主活跃度只保存在 system_config（owner_engagement / owner_last_seen_at）。
 * 不再读写 owner_sessions / owner_login_events，不保存 IP、脱敏 IP、国家/地区或设备 UA。
 */
import type { Env } from '../env';
import { resolveIdentityDb } from './bindings';

export type OwnerEngagementValue = 'active' | 'dormant' | 'unknown';

const ENGAGEMENT_KEY = 'owner_engagement';
const LAST_SEEN_KEY = 'owner_last_seen_at';

export function createOwnerSessionsRepo(env: Env) {
  const identityDb = resolveIdentityDb(env);
  return {
    async putEngagement(engagement: OwnerEngagementValue, lastSeenAt: string | null): Promise<void> {
      const now = new Date().toISOString();
      const stmts = [
        identityDb.prepare(
          `INSERT OR REPLACE INTO system_config (key, value, updated_at) VALUES (?, ?, ?)`,
        ).bind(ENGAGEMENT_KEY, engagement, now),
      ];
      if (lastSeenAt) {
        stmts.push(
          identityDb.prepare(
            `INSERT OR REPLACE INTO system_config (key, value, updated_at) VALUES (?, ?, ?)`,
          ).bind(LAST_SEEN_KEY, lastSeenAt, now),
        );
      }
      await identityDb.batch(stmts);
    },

    async readEngagement(): Promise<{
      engagement: OwnerEngagementValue;
      last_seen_at: string | null;
    }> {
      const rows = await identityDb.prepare(
        `SELECT key, value FROM system_config WHERE key IN (?, ?)`,
      )
        .bind(ENGAGEMENT_KEY, LAST_SEEN_KEY)
        .all<{ key: string; value: string }>();
      let engagement: OwnerEngagementValue = 'unknown';
      let last_seen_at: string | null = null;
      for (const r of rows.results ?? []) {
        if (r.key === ENGAGEMENT_KEY) {
          if (r.value === 'active' || r.value === 'dormant' || r.value === 'unknown') {
            engagement = r.value;
          }
        } else if (r.key === LAST_SEEN_KEY) {
          last_seen_at = r.value;
        }
      }
      return { engagement, last_seen_at };
    },
  };
}

export type OwnerSessionsRepo = ReturnType<typeof createOwnerSessionsRepo>;
