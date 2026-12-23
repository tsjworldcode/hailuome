/**
 * CI / Workers Builds：首次部署写入默认站主凭证（对齐本地 deploy-hailuo-workers.ps1）
 *
 * 默认调用 apps/worker-a/scripts/seed-default-owner.mjs --production --if-empty --yes：
 * 首次部署（表为空）必须通过 OWNER_SEED_PASSWORD 提供强密码（≥8 位含字母+数字）；
 * 已有站主时 --if-empty 直接跳过，不再依赖默认口令。
 *
 * OWNER-RESET-OPT-IN-1：仅当 GitHub workflow_dispatch 手动勾选 reset_owner_credentials=true
 * （传入 RESET_OWNER_CREDENTIALS=true）时改走 --force 显式重置：
 *   - 密码仍只从 OWNER_SEED_PASSWORD Secret / 环境变量读取（绝不接受公开 workflow 输入密码）；
 *   - OWNER-RESET-FALLBACK-1：勾选重置但 OWNER_SEED_PASSWORD 为空/未配置时，不更新密码，自动回退 --if-empty 正常部署；
 *   - 默认沿用 D1 现有用户名，仅原用户名为默认 admin 时强制下次登录改用户名；
 *   - 换新 salt → 旧保险箱/私信身份密钥失效，登录后需重新生成私信身份。
 * 平时任何重复部署、本地 deploy:ci 都不设置该变量 → 永远 --if-empty，不覆盖已有站主。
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

/** 追加到 GitHub Actions 本次运行的步骤摘要（Run 页面可见） */
function appendStepSummary(markdown) {
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (!summaryPath) return;
  try {
    fs.appendFileSync(summaryPath, `${markdown}\n`, 'utf8');
  } catch (err) {
    console.warn('[ci-seed-default-owner] 写入 GITHUB_STEP_SUMMARY 失败：', err?.message || err);
  }
}

/** 在 GitHub Actions 运行页输出醒目的 warning 注解（CLI 下不输出 :: 语法） */
function emitGitHubWarning(title, message) {
  if (String(process.env.GITHUB_ACTIONS ?? '').trim().toLowerCase() === 'true') {
    console.log(`::warning title=${title}::${message}`);
  }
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
  // OWNER-RESET-OPT-IN-1：默认永远只走 --if-empty；仅 GitHub 手动勾选 reset_owner_credentials
  // 传入 RESET_OWNER_CREDENTIALS=true 时，本次才显式走 --force 重置（换 salt）。
  const resetRequested =
    String(process.env.RESET_OWNER_CREDENTIALS ?? '').trim().toLowerCase() === 'true';
  // OWNER-RESET-FALLBACK-1：勾选了重置但没配置 OWNER_SEED_PASSWORD 时不做任何密码更新，
  // 自动回退到正常部署（--if-empty），部署继续完成，已有站主密码保持不变。
  const hasResetPassword = Boolean((process.env.OWNER_SEED_PASSWORD ?? '').trim());
  const effectiveReset = resetRequested && hasResetPassword;
  if (resetRequested && !hasResetPassword) {
    const notice =
      '已勾选 reset_owner_credentials，但 OWNER_SEED_PASSWORD 未配置/为空：本次已跳过密码重置，' +
      '不会修改已有站主用户名和密码，按正常 --if-empty 部署继续（首次部署空表仍需配置强密码）。';
    console.log('\n════ CI：已勾选 reset_owner_credentials，但未设置 OWNER_SEED_PASSWORD → 跳过密码重置，按正常部署继续 ════\n');
    console.log(`  ⚠ ${notice}`);
    emitGitHubWarning('跳过密码重置', notice);
    appendStepSummary(
      [
        '## ⚠️ 已跳过密码重置',
        '',
        `- 你勾选了 \`reset_owner_credentials\`，但仓库 Secret \`OWNER_SEED_PASSWORD\` 未配置或为空。`,
        '- **本次没有修改站主用户名/密码**，已有站主凭据保持不变。',
        '- 已自动回退为正常部署（`seed-default-owner --production --if-empty --yes`）。',
        '- 如需重置密码：先在 Settings → Secrets and variables → Actions 配置 `OWNER_SEED_PASSWORD` 强密码（≥8 位且同时包含字母和数字），再重新运行并勾选 `reset_owner_credentials`。',
        '- 首次部署（`owner_credentials` 空表）仍必须配置 `OWNER_SEED_PASSWORD`，否则本次部署会在 seed 步骤失败。',
      ].join('\n'),
    );
  } else if (effectiveReset) {
    console.log('\n════ CI：显式重置站主凭证（reset_owner_credentials=true → --force，换 salt）════\n');
    console.log('  ⚠ 密码取自仓库 Secret OWNER_SEED_PASSWORD（不会打印）；默认沿用现有用户名，仅默认 admin 时强制改名。');
    console.log('  ⚠ 重置会换 salt：旧保险箱/旧私信身份密钥失效，登录后需到「设置 → 私信与隐私」重新生成私信身份。');
  } else {
    console.log('\n════ CI：seed 默认站主凭证（--if-empty，不覆盖已有站主）════\n');
  }

  try {
    prepareCfEnvForWrangler({ requireAccountId: true });
  } catch (err) {
    die(err?.message || String(err));
  }

  const args = effectiveReset
    ? [seedScript, '--production', '--force', '--yes']
    : [seedScript, '--production', '--if-empty', '--yes'];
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
        'PASSWORD_PROOF_PEPPER 缺失（写站主必须有：GitHub Secret 或 state 备份）、' +
        '重置时 OWNER_SEED_PASSWORD 过弱。',
    );
    die(`seed-default-owner 失败（exit ${r.status}）`);
  }

  if (resetRequested && !hasResetPassword) {
    console.log('  ✓ 已跳过密码重置，按正常部署处理（已有站主密码保持不变）');
    console.log(
      '  ⚠ 提醒：如需重置密码，请先配置 OWNER_SEED_PASSWORD Secret 后再勾选 reset_owner_credentials 重新运行。\n',
    );
    emitGitHubWarning(
      '跳过密码重置',
      '部署已完成，但本次未重置站主密码（OWNER_SEED_PASSWORD 为空）；原站主密码仍可登录。',
    );
  } else {
    console.log(
      effectiveReset
        ? '  ✓ 站主凭证已按 OWNER_SEED_PASSWORD 显式重置（沿用现有用户名；仅默认 admin 强制改名）\n'
        : '  ✓ 站主凭证已处理（空表需 OWNER_SEED_PASSWORD 强密码写入；已有站主则跳过，不修改已有密码）\n',
    );
  }
}

main().catch((err) => {
  console.error('[ci-seed-default-owner] 未捕获异常：', err?.stack || err?.message || err);
  process.exit(2);
});
