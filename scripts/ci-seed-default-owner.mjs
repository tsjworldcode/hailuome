/**
 * CI / Workers Builds：首次部署写入默认站主凭证（对齐本地 deploy-hailuo-workers.ps1）
 *
 * 调用 apps/worker-a/scripts/seed-default-owner.mjs --production --if-empty --yes
 * 首次部署（表为空）必须通过 OWNER_SEED_PASSWORD 提供强密码（≥8 位含字母+数字）；
 * 已有站主时 --if-empty 直接跳过，不再依赖默认口令。
 *
 * 前置：Worker A 已至少 deploy 一次；IDENTITY_DB migration 已 apply；CF env 已 prepare。
 * 运行：node scripts/ci-seed-default-owner.mjs
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepareCfEnvForWrangler } from './ci-prepare-cf-env.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const seedScript = path.join(repoRoot, 'apps', 'worker-a', 'scripts', 'seed-default-owner.mjs');

function die(msg) {
  console.error(`错误：${msg}`);
  process.exit(2);
}

/**
 * M-PWD-PEPPER-1：写站主凭证需要 pepper。来源优先级：GitHub Secret（环境变量）→ 本次 state。
 * 不在这里报错：--if-empty 发现已有站主时 seed 会直接跳过，不需要 pepper；
 * 真要写库时 seed 自己 fail-closed 并给出原因。
 */
function resolvePasswordProofPepper() {
  const fromEnv = (process.env.PASSWORD_PROOF_PEPPER || '').trim();
  if (fromEnv) return fromEnv;
  const statePath =
    process.env.CI_DEPLOY_STATE_PATH || path.join(repoRoot, 'scripts', '.ci-deploy-state.json');
  try {
    const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    return String(state?.secrets?.PASSWORD_PROOF_PEPPER || '').trim();
  } catch {
    return '';
  }
}

async function main() {
  // 中文注释：默认 --if-empty 不碰已有站主；只有工作流手动勾选 reset_owner_credentials 才显式 --force 重置
  const resetOwner =
    process.env.RESET_OWNER_CREDENTIALS === 'true' || process.env.RESET_OWNER_CREDENTIALS === '1';
  console.log(
    `\n════ CI：${resetOwner ? '强制重置站主凭证（--force，换 salt）' : 'seed 默认站主凭证（--if-empty）'}════\n`,
  );

  try {
    prepareCfEnvForWrangler({ requireAccountId: true });
  } catch (err) {
    die(err?.message || String(err));
  }

  const args = [seedScript, '--production', resetOwner ? '--force' : '--if-empty', '--yes'];
  if (process.env.OWNER_SEED_USERNAME || process.env.OWNER_SEED_PASSWORD) {
    args.push('--from-env');
  }

  let r;
  try {
    r = spawnSync(process.execPath, args, {
      cwd: repoRoot,
      encoding: 'utf8',
      env: { ...process.env, CI: 'true', PASSWORD_PROOF_PEPPER: resolvePasswordProofPepper() },
      shell: process.platform === 'win32',
    });
  } catch (err) {
    die(`spawn seed-default-owner 异常：${err?.message || err}`);
  }

  process.stdout.write(r.stdout || '');
  if (r.stderr) process.stderr.write(r.stderr);

  if ((r.status ?? 1) !== 0) {
    console.error(
      '[ci-seed-default-owner] 失败。常见原因：IDENTITY_DB 未 migrate、Worker A 未 deploy、ACCOUNT_ID 缺失、' +
        'PASSWORD_PROOF_PEPPER 缺失（首次写站主必须有：GitHub Secret 或 state 备份）。',
    );
    die(`seed-default-owner 失败（exit ${r.status}）`);
  }

  console.log(
    resetOwner
      ? '  ✓ 站主凭证已按 OWNER_SEED_USERNAME / OWNER_SEED_PASSWORD 强制重置（旧保险箱需重建）\n'
      : '  ✓ 站主凭证已处理（空表需 OWNER_SEED_PASSWORD 强密码写入；已有站主则跳过）\n',
  );
}

main().catch((err) => {
  console.error('[ci-seed-default-owner] 未捕获异常：', err?.stack || err?.message || err);
  process.exit(2);
});
