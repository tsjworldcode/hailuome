/**
 * M-PWD-PEPPER-1 · Worker A `PASSWORD_PROOF_PEPPER` 幂等注入（缺则补、有则留）。
 *
 * 为什么不能覆盖：站主凭证落库值 = HMAC-SHA256(pepper, 客户端 proof)。pepper 一旦改动，
 * 所有站主凭证都会校验失败（fail-closed），站主被锁在外面。所以：
 *  - 线上已有值 → 永不覆盖；轮换必须走 rotate 流程（见 docs/deploy.md），不走部署；
 *  - 线上没有值 → 优先用备份值（token 文件 / GitHub Secret），没有备份才生成新值。
 *
 * 线上值读不出来（Cloudflare 不回显 secret），所以备份是唯一恢复手段，部署前必须确认已备份。
 *
 * CLI：
 *   node scripts/lib/ensure-password-proof-pepper.mjs --probe
 *       打印 present | absent | worker-missing；exit 0；其它错误 exit 3（调用方须 fail-closed）
 *   node scripts/lib/ensure-password-proof-pepper.mjs [--token-file <path>]
 *       缺则补：优先用 token 文件里的备份值，否则生成
 */
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { listWorkerSecretNames, REPO_ROOT } from './ensure-media-ticket-secret.mjs';

export const PASSWORD_PROOF_PEPPER_KEY = 'PASSWORD_PROOF_PEPPER';
/** 与 packages/shared-crypto PASSWORD_PEPPER_MIN_LENGTH 保持一致 */
const MIN_LENGTH = 32;

/** 生成 pepper：32 字节随机 → 64 位 hex；禁止复用其它 secret。 */
export function generatePasswordProofPepper() {
  return crypto.randomBytes(32).toString('hex');
}

/**
 * 探测线上是否已有 pepper。
 * @returns {'present'|'absent'|'worker-missing'}
 *   worker-missing：Worker A 尚未部署（首次部署正常情况）；其它 wrangler 错误原样抛出。
 */
export function probePasswordProofPepper(opts = {}) {
  const workerDir = opts.workerDir || 'apps/worker-a';
  try {
    const names = listWorkerSecretNames({
      workerDir,
      envName: opts.envName || 'production',
      wranglerPkg: opts.wranglerPkg,
      env: opts.env,
    });
    return names.includes(PASSWORD_PROOF_PEPPER_KEY) ? 'present' : 'absent';
  } catch (err) {
    const combined = `${err?.message || ''}\n${err?.stderr || ''}`;
    if (/Worker not found|does not exist|10007/i.test(combined)) return 'worker-missing';
    throw err;
  }
}

/**
 * 缺则补。线上已有 → skipped（不读值、不覆盖）；线上没有 → put 备份值或新生成值。
 * @param {object} opts
 * @param {string} [opts.preferredValue] 备份值（token 文件 / GitHub Secret / state）
 * @returns {{ action: 'skipped'|'created', value: string|null }}
 *   value 仅在 created 时返回，供调用方写回 state / token 备份。
 */
export function ensurePasswordProofPepper(opts = {}) {
  const workerDir = opts.workerDir || 'apps/worker-a';
  const envName = opts.envName || 'production';
  const spawnEnv = { ...(opts.env || process.env), CI: 'true' };
  const state = probePasswordProofPepper({ workerDir, envName, wranglerPkg: opts.wranglerPkg, env: spawnEnv });

  if (state === 'worker-missing') {
    const err = new Error('Worker A 尚未部署，无法注入 PASSWORD_PROOF_PEPPER（请先 deploy Worker A 再运行）');
    err.code = 'WORKER_MISSING';
    throw err;
  }
  if (state === 'present') {
    console.log(`  ↷ skip ${PASSWORD_PROOF_PEPPER_KEY} @ worker-a（线上已有，保留，不覆盖）`);
    return { action: 'skipped', value: null };
  }

  const preferred = typeof opts.preferredValue === 'string' ? opts.preferredValue.trim() : '';
  const value = preferred || generatePasswordProofPepper();
  if (value.length < MIN_LENGTH) {
    throw new Error(`${PASSWORD_PROOF_PEPPER_KEY} 过短（≥${MIN_LENGTH} 字符）`);
  }

  const cwd = path.isAbsolute(workerDir) ? workerDir : path.join(REPO_ROOT, workerDir);
  const bin = process.platform === 'win32' ? 'npx.cmd' : 'npx';
  const args = opts.wranglerPkg
    ? ['--yes', opts.wranglerPkg, 'secret', 'put', PASSWORD_PROOF_PEPPER_KEY, '--env', envName, '--config', 'wrangler.toml']
    : ['wrangler', 'secret', 'put', PASSWORD_PROOF_PEPPER_KEY, '--env', envName, '--config', 'wrangler.toml'];
  console.log(`  → put ${PASSWORD_PROOF_PEPPER_KEY} @ worker-a（${preferred ? '备份值' : '新生成'}，len=${value.length}）`);
  const r = spawnSync(bin, args, {
    cwd,
    input: value,
    encoding: 'utf8',
    env: spawnEnv,
    shell: process.platform === 'win32',
  });
  if ((r.status ?? 1) !== 0) {
    process.stderr.write(r.stderr || r.stdout || '');
    throw new Error(`secret put ${PASSWORD_PROOF_PEPPER_KEY} 失败（exit ${r.status}）`);
  }
  console.log(`  ✓ worker-a  ${PASSWORD_PROOF_PEPPER_KEY}`);
  return { action: 'created', value };
}

/** CLI：读取本地 token 文件（与 ensure-media-ticket-secret 同口径），只打印状态，不打印值。 */
function mainCli() {
  const argv = process.argv.slice(2);
  const probeOnly = argv.includes('--probe');
  const tokenIdx = argv.indexOf('--token-file');
  const tokenPath =
    tokenIdx >= 0 && argv[tokenIdx + 1]
      ? path.resolve(argv[tokenIdx + 1])
      : path.join(REPO_ROOT, 'scripts', 'cloudflare-api-token.json');

  const env = { ...process.env, CI: 'true' };
  let preferred = '';
  if (fs.existsSync(tokenPath)) {
    try {
      const cfg = JSON.parse(fs.readFileSync(tokenPath, 'utf8'));
      if (cfg.CLOUDFLARE_API_TOKEN) env.CLOUDFLARE_API_TOKEN = cfg.CLOUDFLARE_API_TOKEN;
      if (cfg.CLOUDFLARE_ACCOUNT_ID) env.CLOUDFLARE_ACCOUNT_ID = cfg.CLOUDFLARE_ACCOUNT_ID;
      if (cfg.PASSWORD_PROOF_PEPPER) preferred = String(cfg.PASSWORD_PROOF_PEPPER);
      const proxy = cfg.HTTP_PROXY || env.HTTPS_PROXY || env.HTTP_PROXY || '';
      if (proxy) {
        env.HTTPS_PROXY = proxy;
        env.HTTP_PROXY = proxy;
      }
    } catch {
      /* token 文件损坏：按无备份处理，但 probe 仍 fail-closed */
    }
  }

  if (probeOnly) {
    try {
      console.log(probePasswordProofPepper({ env, wranglerPkg: 'wrangler@3.114.17' }));
      process.exit(0);
    } catch (err) {
      console.error(`[ensure-password-proof-pepper] probe 失败：${err?.message || err}`);
      process.exit(3);
    }
  }

  try {
    ensurePasswordProofPepper({ preferredValue: preferred, env, wranglerPkg: 'wrangler@3.114.17' });
    process.exit(0);
  } catch (err) {
    console.error(`[ensure-password-proof-pepper] ${err?.message || err}`);
    process.exit(1);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  mainCli();
}
