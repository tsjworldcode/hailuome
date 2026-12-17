#!/usr/bin/env node
/**
 * M-PWD-PEPPER-1 · 把本次新注入的 PASSWORD_PROOF_PEPPER 备份到 GitHub Secrets。
 *
 * 为什么需要：GitHub Actions 每次都是全新 runner；pepper 只存在 Worker A secret 里，
 * Cloudflare 不回显 secret 值。不备份的话，下次部署无法再 seed 站主，也无法在 D1 被误清时恢复。
 *
 * 只在 ci-put-secrets 真正 put 了新值（state.password_proof_pepper_put === true）时写回，
 * 避免「GitHub 备份」与「Worker 线上值」不一致（线上已有值时 ensure 会跳过，不写备份）。
 *
 * 前置：仓库 Secret `GH_SECRETS_TOKEN`（PAT，能写仓库 Secrets）。未配置则跳过并给出醒目提示。
 * 安全：日志只打印 Secret 名称，不打印值。
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const statePath =
  process.env.CI_DEPLOY_STATE_PATH ||
  path.join(repoRoot, 'scripts', '.ci-deploy-state.json');

const SECRET_NAME = 'PASSWORD_PROOF_PEPPER';

function main() {
  const token = (process.env.GH_SECRETS_TOKEN || '').trim();
  if (!token) {
    console.warn(
      '  ⚠ 未配置 GH_SECRETS_TOKEN：PASSWORD_PROOF_PEPPER 没有 GitHub 备份。' +
        '请立刻把它备份到你的密码管理器（见 docs/deploy.md「PASSWORD_PROOF_PEPPER」）。',
    );
    return 0;
  }

  const repo = (process.env.GITHUB_REPOSITORY || '').trim();
  if (!repo) {
    console.warn('  ⚠ 缺少 GITHUB_REPOSITORY，跳过 PASSWORD_PROOF_PEPPER 备份');
    return 0;
  }

  if (!fs.existsSync(statePath)) {
    console.warn(`  ⚠ 状态文件不存在：${statePath}，跳过 PASSWORD_PROOF_PEPPER 备份`);
    return 0;
  }

  let state;
  try {
    state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  } catch (err) {
    console.warn(`  ⚠ 解析 state 失败：${err?.message || err}，跳过 PASSWORD_PROOF_PEPPER 备份`);
    return 0;
  }

  if (state.password_proof_pepper_put !== true) {
    console.log('  ↷ 本次未新注入 PASSWORD_PROOF_PEPPER（线上已有或未变更），无需写回 GitHub 备份');
    return 0;
  }

  const value = String(state.secrets?.PASSWORD_PROOF_PEPPER || '').trim();
  if (value.length < 32) {
    console.warn('  ⚠ state 中没有可用的 PASSWORD_PROOF_PEPPER，跳过备份');
    return 0;
  }

  const r = spawnSync('gh', ['secret', 'set', SECRET_NAME, '--repo', repo], {
    input: value,
    encoding: 'utf8',
    env: { ...process.env, GH_TOKEN: token },
  });
  if ((r.status ?? 1) !== 0) {
    // 不打印 secret；只截断错误摘要
    const detail = `${r.stderr || ''}${r.stdout || ''}`.replace(/\s+/g, ' ').slice(0, 300);
    console.warn(`  ⚠ 写入 GitHub Secret ${SECRET_NAME} 失败：${detail || `exit ${r.status}`}`);
    return 1;
  }
  console.log(`  ✓ ${SECRET_NAME} → GitHub 仓库 Secret（备份；下次部署自动复用）`);
  return 0;
}

process.exit(main());
