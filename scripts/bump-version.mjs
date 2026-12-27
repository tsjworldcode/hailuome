#!/usr/bin/env node
/**
 * 版本号统一升级脚本（SemVer）：只改版本字段，不创建 git commit / tag。
 *
 * 用法：
 *   npm run version:bump -- 0.2.0
 *
 * 覆盖范围：
 *   - 根目录 / apps / web / packages 下所有 package.json 的 version
 *   - package-lock.json 的根版本与 workspace 包版本（不动第三方依赖条目）
 *   - Worker A / Worker B `/health` 的 version 字段
 *   - 探活 response fixture 的 response.body.version
 *   - docs/worker-a-api.md 的 /health 响应示例
 *
 * 发布步骤见 docs/release.md「版本号规则与发版流程」。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function fail(message) {
  console.error(`[version:bump] ${message}`);
  process.exit(1);
}

const next = (process.argv[2] || '').trim();
if (!/^\d+\.\d+\.\d+$/.test(next)) {
  fail('用法：npm run version:bump -- <major>.<minor>.<patch>（例如 0.2.0）');
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function writeJson(file, value) {
  // 保留原文件的缩进与换行风格，避免整文件无意义重排（尤其 package-lock.json）
  const old = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const indent = old.match(/^\{\r?\n([ \t]+)"/)?.[1] ?? '  ';
  const eol = old.includes('\r\n') ? '\r\n' : '\n';
  let out = JSON.stringify(value, null, indent);
  if (eol === '\r\n') out = out.replace(/\n/g, '\r\n');
  fs.writeFileSync(file, out + eol, 'utf8');
}

function updatePackageJsonVersion(file, fromVersion, toVersion) {
  const text = fs.readFileSync(file, 'utf8');
  const re = new RegExp(`("version"\\s*:\\s*")${fromVersion.replace(/\./g, '\\.')}(")`);
  if (!re.test(text)) fail(`${path.relative(ROOT, file)} 中找不到 "version": "${fromVersion}"`);
  fs.writeFileSync(file, text.replace(re, `$1${toVersion}$2`), 'utf8');
  return file;
}

function listPackageJsonFiles() {
  const files = [
    'package.json',
    'apps/worker-a/package.json',
    'apps/worker-b/package.json',
    'web/package.json',
  ];
  const packagesDir = path.join(ROOT, 'packages');
  if (fs.existsSync(packagesDir)) {
    for (const name of fs.readdirSync(packagesDir).sort()) {
      const file = path.join('packages', name, 'package.json');
      if (fs.existsSync(path.join(ROOT, file))) files.push(file.split(path.sep).join('/'));
    }
  }
  return files;
}

const current = String(readJson(path.join(ROOT, 'package.json')).version || '').trim();
if (!/^\d+\.\d+\.\d+$/.test(current)) fail(`根 package.json 当前版本非法：${JSON.stringify(current)}`);
if (next === current) {
  console.log(`[version:bump] 当前已是 ${next}，无需修改`);
  process.exit(0);
}

// 1) 各 package.json
const pkgFiles = listPackageJsonFiles();
for (const rel of pkgFiles) {
  updatePackageJsonVersion(path.join(ROOT, rel), current, next);
}
console.log(`package.json x${pkgFiles.length}: ${current} -> ${next}`);

// 2) package-lock.json：只更新根与 workspace 条目，保留第三方依赖版本与格式
const lockPath = path.join(ROOT, 'package-lock.json');
if (fs.existsSync(lockPath)) {
  const lock = readJson(lockPath);
  if (lock.version) lock.version = next;
  if (lock.packages?.['']) lock.packages[''].version = next;
  // lock.packages 的 workspace 键是目录路径（如 "apps/worker-a"），不是 package.json 相对路径
  let workspaceEntries = 0;
  for (const rel of pkgFiles) {
    if (rel === 'package.json') continue;
    const ws = rel.replace(/\/package\.json$/, '');
    if (lock.packages?.[ws]) {
      lock.packages[ws].version = next;
      workspaceEntries += 1;
    }
  }
  if (workspaceEntries !== pkgFiles.length - 1) {
    fail(`package-lock.json 工作区条目数量不匹配：期望 ${pkgFiles.length - 1}，实际 ${workspaceEntries}`);
  }
  writeJson(lockPath, lock);
  console.log(`package-lock.json workspace entries -> ${next} (${workspaceEntries})`);
}

// 3) Worker /health 版本常量
const workerIndexes = ['apps/worker-a/src/index.ts', 'apps/worker-b/src/index.ts'];
for (const rel of workerIndexes) {
  const file = path.join(ROOT, rel);
  const text = fs.readFileSync(file, 'utf8');
  const pattern = new RegExp(`version:\\s*'${current.replace(/\./g, '\\.')}'`, 'g');
  if (!pattern.test(text)) fail(`${rel} 中找不到 version: '${current}'`);
  fs.writeFileSync(file, text.replace(pattern, `version: '${next}'`), 'utf8');
  console.log(`${rel} /health version -> ${next}`);
}

// 4) 探活 response fixture
for (const rel of [
  'scripts/fixtures/responses/node/worker-a-health-200.json',
  'scripts/fixtures/responses/node/worker-b-health-200.json',
]) {
  const file = path.join(ROOT, rel);
  if (!fs.existsSync(file)) continue;
  const fixture = readJson(file);
  if (fixture?.response?.body && 'version' in fixture.response.body) {
    fixture.response.body.version = next;
    writeJson(file, fixture);
    console.log(`${rel} body.version -> ${next}`);
  }
}

// 5) API 文档中的 /health 响应示例
const apiDoc = path.join(ROOT, 'docs/worker-a-api.md');
if (fs.existsSync(apiDoc)) {
  const text = fs.readFileSync(apiDoc, 'utf8');
  const updated = text.replace(
    new RegExp(`(\\{ "ok": true, "service": "worker-a", "version": ")${current.replace(/\./g, '\\.')}(" \\})`, 'g'),
    `$1${next}$2`,
  );
  if (updated !== text) {
    fs.writeFileSync(apiDoc, updated, 'utf8');
    console.log(`docs/worker-a-api.md /health example -> ${next}`);
  }
}

console.log(`\n[version:bump] 已将版本从 ${current} 升级到 ${next}。`);
console.log('下一步：更新 docs/release.md 发布记录与官网更新日志 → 提交 → push/公开快照 → 创建 v' + next + ' tag 与 GitHub Release → 部署三节点。');
