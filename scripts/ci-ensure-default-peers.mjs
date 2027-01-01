/**
 * CI / Workers Builds：部署后把默认节点配置写入 IDENTITY_DB.system_config。
 * 配置来源：
 *   - 环境变量 DEFAULT_PEERS_JSON（GitHub Secret；公开仓/私有仓均可用）
 *   - 私有仓本地文件 apps/worker-a/scripts/default-peers.json（公开仓快照不含该文件）
 * 未配置任何来源时由 ensure-default-peers.mjs 警告并 exit 0，不阻断普通用户部署。
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepareCfEnvForWrangler } from './ci-prepare-cf-env.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const ensureScript = path.join(repoRoot, 'apps', 'worker-a', 'scripts', 'ensure-default-peers.mjs');

function main() {
  // 私有仓即使没配 Secret 也会读取本地 default-peers.json；统一先准备 CF 环境，未配置时脚本自行跳过
  try {
    prepareCfEnvForWrangler({ requireAccountId: true });
  } catch (err) {
    console.error(`[ci-ensure-default-peers] 准备 CF 环境失败：${err?.message || err}`);
    process.exit(2);
  }
  const r = spawnSync(process.execPath, [ensureScript, '--production', '--yes'], {
    cwd: repoRoot,
    encoding: 'utf8',
    env: { ...process.env, CI: 'true' },
    shell: process.platform === 'win32',
  });
  process.stdout.write(r.stdout || '');
  if (r.stderr) process.stderr.write(r.stderr);
  if ((r.status ?? 1) !== 0) {
    console.error(`[ci-ensure-default-peers] ensure-default-peers 失败（exit ${r.status}）`);
    process.exit(r.status ?? 1);
  }
}

main();
