#!/usr/bin/env node
/**
 * P2W-M2：Workers Static Assets 路由 / headers / .assetsignore 契约。
 * 对照 M0 Pages 基线：14 页静态、尾斜杠、SPA fallback、_headers、无 _redirects。
 * 运行：npm run test:web-worker-routing
 */
import fs from 'node:fs';
import path from 'node:path';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const exists = (rel) => fs.existsSync(path.join(root, rel));
let passed = 0;
let failed = 0;
function check(label, ok) {
  if (ok) {
    console.log(`  ✅ ${label}`);
    passed += 1;
  } else {
    console.log(`  ❌ ${label}`);
    failed += 1;
  }
}

console.log('\n=== P2W-M2 Web Worker 路由 / headers 契约 ===\n');

const wrangler = read('web/wrangler.toml');
const headers = read('web/public/_headers');
const assetsIgnore = read('web/public/.assetsignore');
const allowlist = JSON.parse(read('packages/shared-utils/owner-gateway-allowlist.json'));

// §1 run_worker_first 目标路由矩阵（M4-4：Wrangler 4 数组模式）
const expectedPatterns = new Set(['/api', '/api/*', '/auth', '/auth/*']);
for (const prefix of allowlist.publicWorkerBPrefixes) {
  if (prefix.endsWith('/')) {
    expectedPatterns.add(`${prefix}*`);
  } else {
    expectedPatterns.add(prefix);
    expectedPatterns.add(`${prefix}/*`);
  }
}
// Wrangler 4 会把被 /api/* 覆盖的 /api/follower-tokens 等判为 redundant，故按语义覆盖判定
const covered = (pattern) =>
  wrangler.includes(`"${pattern}"`) ||
  (pattern.startsWith('/api/') && /"\/api\/\*"/.test(wrangler));
const missing = [...expectedPatterns].filter((pattern) => !covered(pattern));
check(
  `run_worker_first 数组覆盖 SSOT 全部 public 前缀（${expectedPatterns.size} 项，缺 ${missing.length}）`,
  missing.length === 0,
);
check('目标矩阵不包含裸 /groups 静态页路径', !/\[\s*"\/groups"\s*,/.test(wrangler));
check('Wrangler 4 数组模式 run_worker_first 已启用', /run_worker_first\s*=\s*\[/.test(wrangler));
check(
  '不保留被 /api/* 覆盖的冗余子规则（Wrangler 4 会报 invalid routes）',
  !/run_worker_first\s*=\s*\[[^\]]*"\/api\/(?:follower-tokens|media\/tickets)/.test(wrangler),
);
check('M0 基线：not_found_handling = single-page-application 保持未知路径 SPA fallback', /not_found_handling\s*=\s*"single-page-application"/.test(wrangler));
check('占位符配置不含真实 hailuo-web 真值', !/hailuo-web-[0-9a-f]{6}-[0-9a-f]{28}/.test(wrangler) && /hailuo-web-prod-placeholder/.test(wrangler));

// §2 _headers 基线：Page 规则原样保留
check('/_astro/* immutable', /\/_astro\/\*[\s\S]*?Cache-Control:\s*public,\s*max-age=31536000,\s*immutable/.test(headers));
check('/sw.js no-cache', /\/sw\.js[\s\S]*?Cache-Control:\s*no-cache/.test(headers));
check('/deploy-env.json no-store', /\/deploy-env\.json[\s\S]*?Cache-Control:\s*no-store/.test(headers));
check('/site-version.json no-store', /\/site-version\.json[\s\S]*?Cache-Control:\s*no-store/.test(headers));
check('全站 CSP/Referrer/X-Content-Type/Permissions-Policy', /Content-Security-Policy:/.test(headers) && /Referrer-Policy:\s*strict-origin-when-cross-origin/.test(headers) && /X-Content-Type-Options:\s*nosniff/.test(headers) && /Permissions-Policy:/.test(headers));

// §3 _redirects / _routes.json / 静态产物
check('当前无 _redirects（保持 M0 基线）', !exists('web/public/_redirects'));
check('.assetsignore 排除 _routes.json 与 worker/', /_routes\.json/.test(assetsIgnore) && /worker\//.test(assetsIgnore));
check('源码 public 无 _routes.json', !exists('web/public/_routes.json'));
if (exists('web/dist')) {
  check('构建产物 dist/.assetsignore 已复制且含 _routes.json', exists('web/dist/.assetsignore') && /_routes\.json/.test(read('web/dist/.assetsignore')));
  check('构建产物 dist 不含 _routes.json', !exists('web/dist/_routes.json'));
  check('构建产物 dist 不含 worker/ 源码', !exists('web/dist/worker'));
}

// §4 14 个页面（与 M0 基线一致）
const pageFiles = fs.readdirSync(path.join(root, 'web/src/pages')).filter((f) => f.endsWith('.astro'));
check(`Astro 静态页面数量仍为 14（当前 ${pageFiles.length}）`, pageFiles.length === 14);

console.log(`\n通过：${passed}，失败：${failed}\n`);
process.exit(failed > 0 ? 1 : 0);
