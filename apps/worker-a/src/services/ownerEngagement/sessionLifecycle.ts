/**
 * PRIVACY-LOGIN-RECORD-OFF-1：站主活跃度心跳（仅写 system_config 的 active/last_seen_at）。
 * 已取消最近登录设备记录：不创建会话行、不记登录审计事件、不读取或保存 IP / 国家 / User-Agent。
 */
import type { Env } from '../../env';
import { createOwnerSessionsRepo } from '../../db/ownerSessionsRepo';
import { resolveOwnerSessionTtlSec } from '../../lib/ownerSessionCrypto';

export type LogoutResult = {
  ended: boolean;
  owner_engagement: 'active' | 'dormant';
};

/** 登录成功 / 心跳：只更新活跃度时间，不落任何设备或 IP 记录 */
export async function markOwnerEngagementActive(env: Env): Promise<{ last_seen_at: string }> {
  const now = new Date().toISOString();
  await createOwnerSessionsRepo(env).putEngagement('active', now);
  return { last_seen_at: now };
}

/** 结束当前活跃状态（无会话表可结束，返回 ended=false） */
export async function logoutOwnerSession(env: Env): Promise<LogoutResult> {
  await createOwnerSessionsRepo(env).putEngagement('dormant', null);
  return { ended: false, owner_engagement: 'dormant' };
}

/** M34-2 Cron：无心跳窗口内 active → dormant；仅读 system_config，不依赖会话记录 */
export async function readOwnerEngagementForCron(env: Env): Promise<'active' | 'dormant' | 'unknown'> {
  const repo = createOwnerSessionsRepo(env);
  const snap = await repo.readEngagement();
  const ttlSec = resolveOwnerSessionTtlSec(env.OWNER_SESSION_TTL_SEC);
  const cutoff = new Date(Date.now() - ttlSec * 1000).toISOString();
  if (snap.engagement === 'active' && snap.last_seen_at && snap.last_seen_at >= cutoff) {
    return 'active';
  }
  if (snap.engagement === 'unknown' && !snap.last_seen_at) return 'unknown';
  return 'dormant';
}
