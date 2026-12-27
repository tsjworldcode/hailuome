/**
 * GET /api/local/d1-storage-alert — 首页 D1 存储 80% 告警状态（D1-STORAGE-ALERT-NODE-1）。
 * 站主 JWT 鉴权；只读 system_config 中由节点 Cron 写入的状态，缺失/过期时补测一次。
 */
import type { Hono } from 'hono';
import { getD1StorageAlertForHomepage } from '../../lib/d1StorageAlert';
import type { LocalReadsAppEnv } from './app';

export function registerD1StorageAlertRoutes(app: Hono<LocalReadsAppEnv>): void {
  app.get('/d1-storage-alert', async (c) => {
    try {
      const state = await getD1StorageAlertForHomepage(c.env);
      return c.json({ ok: true, data: state });
    } catch (err) {
      console.error('[local-reads/d1-storage-alert] 读取 D1 存储告警状态失败', err);
      return c.json(
        { ok: false, error_code: 'D1_STORAGE_ALERT_FAILED', message: '读取 D1 存储告警状态失败' },
        500,
      );
    }
  });
}
