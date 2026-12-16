#!/usr/bin/env node
/**
 * RTC-AUTO-TURN-1 · 把本次部署的 TURN Key 持久化到 GitHub Secrets。
 *
 * 为什么需要：GitHub Actions 每次运行都是全新 runner，`.ci-deploy-state.json`
 * 不会跨运行保留；不持久化就会每次重新创建 TURN Key。
 *
 * 前置：仓库 Secret `GH_SECRETS_TOKEN`（PAT，需能写仓库 Secrets；
 * classic PAT 用 `repo`，fine-grained 用 Secrets: Read and write）。
 * 没有该 Secret 时本脚本跳过，部署仍成功（只是下次会新建 Key）。
 *
 * 安全：日志与错误只打印 Secret 名称，不打印值。
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const statePath =
  process.env.CI_DEPLOY_STATE_PATH ||
  path.join(repoRoot, 'scripts', '.ci-deploy-state.json');

const SECRET_NAMES = ['TURN_KEY_ID', 'TURN_KEY_SECRET'];

function log(msg) {
  console.log(msg);
}

function main() {
  const token = (process.env.GH_SECRETS_TOKEN || '').trim();
  if (!token) {
    log('  ↷ 未配置 GH_SECRETS_TOKEN，跳过 TURN Key 持久化（下次部署会新建 Key）');
    return 0;
  }

  const repo = (process.env.GITHUB_REPOSITORY || '').trim();
  if (!repo) {
    console.warn('  ⚠ 缺少 GITHUB_REPOSITORY，跳过 TURN Key 持久化');
    return 0;
  }

  if (!fs.existsSync(statePath)) {
    console.warn(`  ⚠ 状态文件不存在：${statePath}，跳过 TURN Key 持久化`);
    return 0;
  }

  let state;
  try {
    state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  } catch (err) {
    console.warn(`  ⚠ 解析 state 失败：${err?.message || err}，跳过 TURN Key 持久化`);
    return 0;
  }

  const secrets = state.secrets || {};
  const values = {
    TURN_KEY_ID: String(secrets.TURN_KEY_ID || '').trim(),
    TURN_KEY_SECRET: String(secrets.TURN_KEY_SECRET || '').trim(),
  };
  if (!values.TURN_KEY_ID || !values.TURN_KEY_SECRET) {
    log('  ↷ 本次部署未产生 TURN Key（未开通或已降级），无需持久化');
    return 0;
  }

  let failed = 0;
  for (const name of SECRET_NAMES) {
    const r = spawnSync('gh', ['secret', 'set', name, '--repo', repo], {
      input: values[name],
      encoding: 'utf8',
      env: { ...process.env, GH_TOKEN: token },
    });
    if ((r.status ?? 1) !== 0) {
      failed += 1;
      // 不打印 secret；只截断错误摘要
      const detail = `${r.stderr || ''}${r.stdout || ''}`.replace(/\s+/g, ' ').slice(0, 300);
      console.warn(`  ⚠ 写入 GitHub Secret ${name} 失败：${detail || `exit ${r.status}`}`);
    } else {
      log(`  ✓ ${name} → GitHub 仓库 Secret（下次部署复用）`);
    }
  }
  return failed > 0 ? 1 : 0;
}

process.exit(main());
