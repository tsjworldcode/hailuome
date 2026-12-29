/**
 * P0 改密安全门禁：改密只允许换保险箱外层。
 * 改密前确认：
 * 1) 仍挂在 password_hash 下的旧业务包裹已全部迁到 vault（迁移失败/无法确认则阻断）；
 * 2) 已有保险箱外层时，当前会话必须已拿到 vault 主密钥，避免 server 密码已改后无法重包外层。
 * 阻断发生在 client.changePassword 之前，因此不会先改登录密码再发现旧数据解不开。
 */
import { getVaultMasterKeyHex } from './vaultSession';
import {
  inspectLegacyWraps,
  legacyWrapInspectionBlocksChange,
  migrateLegacyWrapsToVault,
} from './migrateLegacyWrapsToVault';
import type { createWorkerAClient } from './workerA';

type WorkerAClient = ReturnType<typeof createWorkerAClient>;

export type PasswordChangePreflightResult =
  | 'ok'
  | 'legacy_blocked'
  | 'vault_locked'
  | 'unknown';

export async function preflightPasswordChange(
  client: WorkerAClient,
  oldPasswordHash: string,
): Promise<PasswordChangePreflightResult> {
  let before;
  try {
    before = await inspectLegacyWraps(client);
  } catch {
    return 'unknown';
  }
  if (before.uninspectable) return 'unknown';

  if (before.total > 0) {
    if (!getVaultMasterKeyHex()) return 'vault_locked';
    try {
      await migrateLegacyWrapsToVault(client, oldPasswordHash);
    } catch {
      return 'unknown';
    }
    let after;
    try {
      after = await inspectLegacyWraps(client);
    } catch {
      return 'unknown';
    }
    if (after.uninspectable) return 'unknown';
    if (legacyWrapInspectionBlocksChange(after)) return 'legacy_blocked';
  }

  // 已有外层但没有会话 vault 明文：不能保证改密后还能用旧 vault 主密钥重包外层。
  let remote;
  try {
    remote = await client.getOwnerWrappedVault();
  } catch {
    return 'unknown';
  }
  if (remote && !getVaultMasterKeyHex()) return 'vault_locked';
  return 'ok';
}
