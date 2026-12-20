/**
 * 私有扩展挂载点（公开仓默认空实现）。
 *
 * 部署脚本检测到本地 gitignored 文件 scripts/private/worker-a-extensions.ts 时，
 * 会在 typecheck/部署前临时把该文件复制覆盖本文件，部署完成后恢复为空实现；
 * 普通用户从公开仓部署时只有本空实现，不存在任何私有功能。
 */
import type { Hono } from 'hono';
import type { Env, AppVariables } from './env';

export function registerPrivateExtensions(
  _app: Hono<{ Bindings: Env; Variables: AppVariables }>,
): void {
  // 默认不挂载任何私有路由
}
