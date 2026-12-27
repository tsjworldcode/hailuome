#!/usr/bin/env node
/**
 * P2W-M3-1：把 web/wrangler.toml 的 production 占位符 patch 为本次节点真值。
 *
 * 占位符来源：token 文件 / state（WEB_WORKER_NAME 优先，回退 PAGES_PROJECT_NAME）。
 * 只改 web/wrangler.toml；真实值在部署结束由 restore:wrangler-placeholders 备份 .bak 并还原占位。
 *
 * 用法：node scripts/patch-web-worker-toml.mjs --token-file scripts/cloudflare-api-token.json
 *       node scripts/patch-web-worker-toml.mjs --token-file ... --check
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_WEB_WORKER_TOML = path.join(REPO_ROOT, 'web', 'wrangler.toml');

export function resolveWebWorkerPatchValues(config) {
  const pick = (...keys) => {
    for (const key of keys) {
      const v = config?.[key];
      if (v != null && String(v).trim()) return String(v).trim();
    }
    return '';
  };
  const workerName = pick('WEB_WORKER_NAME', 'PAGES_PROJECT_NAME', 'web_worker_name', 'pages_project_name');
  const workerAName = pick('WORKER_A_NAME');
  const workerBName = pick('WORKER_B_NAME');
  const stateKvId = pick('STATE_KV_ID');
  const workerBUrl = pick('WORKER_B_URL', 'WORKER_B_HOST');
  const registryUrl = pick('REGISTRY_URL') || 'https://hailuo-registry.allovo.eu.org';
  const missing = [];
  if (!workerName) missing.push('WEB_WORKER_NAME/PAGES_PROJECT_NAME');
  if (!workerAName) missing.push('WORKER_A_NAME');
  if (!workerBName) missing.push('WORKER_B_NAME');
  if (!stateKvId) missing.push('STATE_KV_ID');
  if (!workerBUrl) missing.push('WORKER_B_URL/WORKER_B_HOST');
  if (missing.length > 0) {
    throw new Error(`patch-web-worker-toml 缺少字段：${missing.join(', ')}`);
  }
  return {
    workerName,
    workerAName,
    workerBName,
    stateKvId,
    workerBUrl: workerBUrl.replace(/\/+$/, ''),
    registryUrl: registryUrl.replace(/\/+$/, ''),
  };
}

export function patchWebWorkerTomlText(text, values) {
  let out = text;
  // top-level name + [env.production] name（两处占位）
  out = out.replace(/^name\s*=\s*"[^"]*"/m, `name = "${values.workerName}"`);
  out = out.replace(
    /(\[env\.production\]\s*\nname\s*=\s*")[^"]*(")/m,
    `$1${values.workerName}$2`,
  );
  const patchService = (binding, service) => {
    const re = new RegExp(
      `(\\[\\[env\\.production\\.services\\]\\]\\s*\\n\\s*binding\\s*=\\s*"${binding}"\\s*\\n\\s*service\\s*=\\s*")[^"]*(")`,
    );
    if (!re.test(out)) throw new Error(`web/wrangler.toml 缺少 ${binding} service binding 占位`);
    out = out.replace(re, `$1${service}$2`);
  };
  patchService('WORKER_A', values.workerAName);
  patchService('WORKER_B', values.workerBName);

  const kvRe = /(\[\[env\.production\.kv_namespaces\]\]\s*\n\s*binding\s*=\s*"STATE_KV"\s*\n\s*id\s*=\s*")[^"]*(")/;
  if (!kvRe.test(out)) throw new Error('web/wrangler.toml 缺少 STATE_KV kv_namespaces 占位');
  out = out.replace(kvRe, `$1${values.stateKvId}$2`);

  const patchVar = (key, value) => {
    const re = new RegExp(`^(${key}\\s*=\\s*")[^"]*(")`, 'm');
    if (!re.test(out)) throw new Error(`web/wrangler.toml 缺少 var ${key}`);
    out = out.replace(re, `$1${value}$2`);
  };
  patchVar('PUBLIC_WORKER_B_URL', values.workerBUrl);
  patchVar('PUBLIC_REGISTRY_URL', values.registryUrl);
  return out;
}

export function findUnpatchedWebWorkerPlaceholders(text) {
  const found = [];
  for (const token of [
    'hailuo-web-prod-placeholder',
    'hailuo-worker-a-prod-placeholder',
    'hailuo-worker-b-prod-placeholder',
    'STATE_KV-prod-placeholder',
    'hailuo-worker-b-prod-placeholder.workers.dev',
  ]) {
    if (text.includes(token)) found.push(token);
  }
  return found;
}

function parseArgs(argv) {
  const opts = { tokenFile: path.join(REPO_ROOT, 'scripts', 'cloudflare-api-token.json'), check: false };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--token-file' && argv[i + 1]) opts.tokenFile = path.resolve(argv[++i]);
    else if (argv[i] === '--toml' && argv[i + 1]) opts.toml = path.resolve(argv[++i]);
    else if (argv[i] === '--check') opts.check = true;
    else if (argv[i] === '--help' || argv[i] === '-h') {
      console.log('用法：node scripts/patch-web-worker-toml.mjs --token-file <path> [--toml <path>] [--check]');
      process.exit(0);
    } else {
      throw new Error(`未知参数：${argv[i]}`);
    }
  }
  return opts;
}

const isMain =
  process.argv[1] &&
  (process.argv[1].endsWith('patch-web-worker-toml.mjs') ||
    process.argv[1].includes('patch-web-worker-toml'));

if (isMain) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    const tomlPath = opts.toml || DEFAULT_WEB_WORKER_TOML;
    const config = JSON.parse(fs.readFileSync(opts.tokenFile, 'utf8').replace(/^\uFEFF/, ''));
    if (opts.check) {
      const text = fs.readFileSync(tomlPath, 'utf8');
      const found = findUnpatchedWebWorkerPlaceholders(text);
      if (found.length > 0) {
        console.error(`[patch-web-worker-toml] 仍含占位符：${found.join(', ')}`);
        process.exit(1);
      }
      console.log('[patch-web-worker-toml] check ok（无占位符）');
      process.exit(0);
    }
    const values = resolveWebWorkerPatchValues(config);
    const text = fs.readFileSync(tomlPath, 'utf8');
    const patched = patchWebWorkerTomlText(text, values);
    fs.writeFileSync(tomlPath, patched, 'utf8');
    console.log(
      `[patch-web-worker-toml] patched ${path.relative(REPO_ROOT, tomlPath)} worker=${values.workerName}`,
    );
  } catch (err) {
    console.error(`[patch-web-worker-toml] 失败：${err instanceof Error ? err.message : err}`);
    process.exit(1);
  }
}
