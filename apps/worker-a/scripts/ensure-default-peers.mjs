/**
 * DEFAULT-PEERS-1 · 部署后确保默认节点配置写入 IDENTITY_DB.system_config：
 *   - default_peers_json：默认节点列表（新节点首次部署后 Cron 引导关注/加好友用）
 *   - friend_requests_auto_accept_enabled：仅当本节点自身就是默认节点之一时置 'true'（自动同意/自动回关）
 *
 * 配置来源优先级：
 *   1) 环境变量 DEFAULT_PEERS_JSON（CI 用 GitHub Secret；公开仓/私有仓部署都可配置）
 *   2) 私有仓本地文件 apps/worker-a/scripts/default-peers.json（公开仓快照不包含此文件）
 * 没有配置来源时打印警告并退出 0（普通用户用公开仓部署仍可正常完成，只是不做默认节点引导）。
 *
 * 用法：
 *   node apps/worker-a/scripts/ensure-default-peers.mjs --production --yes
 *   node apps/worker-a/scripts/ensure-default-peers.mjs --production --yes --dry-run
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const WORKER_A_DIR = path.resolve(SCRIPT_DIR, '..');
const LOCAL_CONFIG_PATH = path.join(SCRIPT_DIR, 'default-peers.json');
const D1_BINDING = 'IDENTITY_DB';

function parseArgs(argv) {
  const opts = { target: 'local', yes: false, dryRun: false };
  for (const a of argv) {
    if (a === '--local') opts.target = 'local';
    else if (a === '--preview') opts.target = 'preview';
    else if (a === '--production' || a === '--remote') opts.target = 'production';
    else if (a === '--yes' || a === '-y') opts.yes = true;
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--help' || a === '-h') {
      console.log('用法：node ensure-default-peers.mjs [--local|--preview|--production] [--yes] [--dry-run]');
      process.exit(0);
    } else {
      console.error(`未知参数：${a}`);
      process.exit(2);
    }
  }
  return opts;
}

function normalizeUrl(raw) {
  return String(raw ?? '').trim().replace(/\/+$/, '');
}

function parsePeers(raw) {
  let data = raw;
  if (typeof raw === 'string') {
    try {
      data = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  const list = Array.isArray(data)
    ? data
    : data && typeof data === 'object' && Array.isArray(data.peers)
      ? data.peers
      : [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const url = normalizeUrl(item.worker_b_url);
    const handle = String(item.handle ?? '').trim().toLowerCase();
    if (!/^https:\/\/[^\s]+$/i.test(url) || !/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(handle)) continue;
    const key = `${url.toLowerCase()}\n${handle}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      worker_b_url: url,
      handle,
      display_name: String(item.display_name ?? '').trim().slice(0, 100) || handle,
    });
    if (out.length >= 20) break;
  }
  return out;
}

function loadPeers() {
  // 去掉 BOM/首尾空白：GitHub Secret 可能带上 BOM 或换行
  const fromEnv = (process.env.DEFAULT_PEERS_JSON ?? '').replace(/^\uFEFF/, '').trim();
  if (fromEnv) {
    const peers = parsePeers(fromEnv);
    if (peers.length > 0) return { peers, source: 'env' };
    console.warn('[default-peers] DEFAULT_PEERS_JSON 解析失败或为空，继续尝试本地 default-peers.json');
  }
  if (existsSync(LOCAL_CONFIG_PATH)) {
    try {
      const raw = readFileSync(LOCAL_CONFIG_PATH, 'utf8').replace(/^\uFEFF/, '');
      return { peers: parsePeers(raw), source: 'local-file' };
    } catch {
      return { peers: [], source: 'local-file' };
    }
  }
  return { peers: [], source: 'none' };
}

function wranglerArgs(target) {
  const args = ['d1', 'execute', D1_BINDING, '--config', 'wrangler.toml'];
  if (target === 'local') args.push('--local');
  else if (target === 'preview') args.push('--env', 'preview', '--remote');
  else args.push('--env', 'production', '--remote');
  return args;
}

function resolveWranglerCli(startDir) {
  let dir = startDir;
  for (let i = 0; i < 6; i += 1) {
    const candidate = path.join(dir, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
    if (existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

function runWrangler(target, sql) {
  const oneLineSql = sql.replace(/\s+/g, ' ').trim();
  const cliArgs = [...wranglerArgs(target), '--command', oneLineSql];
  const cliEntry = resolveWranglerCli(WORKER_A_DIR);
  const env = { ...process.env, CI: 'true' };
  const spawnOpts = { cwd: WORKER_A_DIR, env, stdio: 'inherit', shell: false };
  if (cliEntry) {
    return spawnSync(process.execPath, [cliEntry, ...cliArgs], spawnOpts);
  }
  if (process.platform === 'win32') {
    console.error('错误：未找到 wrangler CLI（node_modules/wrangler/bin/wrangler.js），请先在仓库根执行 npm install');
    process.exit(1);
  }
  return spawnSync('npm', ['exec', '--', 'wrangler', ...cliArgs], spawnOpts);
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const { peers, source } = loadPeers();
  if (peers.length === 0) {
    console.log('[default-peers] 未配置 DEFAULT_PEERS_JSON / 本地 default-peers.json，跳过默认节点配置（普通部署不受影响）');
    return;
  }

  const esc = (s) => String(s).replace(/'/g, "''");
  const peersJson = JSON.stringify({ peers });
  const urls = peers.map((p) => `'${esc(normalizeUrl(p.worker_b_url).toLowerCase())}'`).join(', ');
  const nowExpr = `strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`;
  const sql = [
    `INSERT OR REPLACE INTO system_config (key, value, updated_at) VALUES ('default_peers_json', '${esc(peersJson)}', ${nowExpr})`,
    `INSERT OR REPLACE INTO system_config (key, value, updated_at) SELECT 'friend_requests_auto_accept_enabled', 'true', ${nowExpr} WHERE EXISTS (SELECT 1 FROM users WHERE lower(rtrim(trim(worker_b_url), '/')) IN (${urls})) OR EXISTS (SELECT 1 FROM system_config WHERE key = 'worker_b_url' AND lower(rtrim(trim(value), '/')) IN (${urls}))`,
  ].join('; ') + ';';

  console.log(
    `[default-peers] 来源=${source}，节点数=${peers.length}，目标=${opts.target}${opts.dryRun ? '（dry-run）' : ''}`,
  );
  if (opts.dryRun) {
    console.log(sql);
    return;
  }
  if (!opts.yes) {
    console.error('错误：写入 D1 需显式加 --yes（部署脚本会自动带上）');
    process.exit(1);
  }
  const res = runWrangler(opts.target, sql);
  if (res.status !== 0) {
    console.error(`[default-peers] wrangler d1 execute 失败（exit ${res.status}）`);
    process.exit(res.status ?? 1);
  }
  console.log('[default-peers] 已写入 D1：default_peers_json + 命中的默认节点自动同意开关');
}

main();
