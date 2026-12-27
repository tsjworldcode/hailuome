#!/usr/bin/env node
/**
 * P2W-M3-3 + P2W-DUAL-WEB-1：同时部署 Web Worker（Static Assets + Owner Gateway）与
 * Cloudflare Pages（同一份 dist + Pages Functions 双 Web 入口，兼顾中国大陆 pages.dev 可达性）。
 *
 * 流程：gen allowlist → build web → patch web/wrangler.toml → wrangler deploy（+ secret put）
 *       → ensure Pages 项目 → PATCH Pages 绑定（含 WEB_WORKER）→ wrangler pages deploy dist。
 * 旧 deploy-pages-only.mjs 保留用于 Pages 单独热修。
 *
 * 用法：node scripts/deploy-web-only.mjs [--token-file scripts/cloudflare-api-token.json] [--skip-build] [--skip-pages] [--dry-run]
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_WEB_WORKER_TOML,
  patchWebWorkerTomlText,
  resolveWebWorkerPatchValues,
} from './patch-web-worker-toml.mjs';
import { resolveDeployUrlsFromConfig } from './resolve-deploy-urls.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WRANGLER_JS = path.join(root, 'node_modules', 'wrangler', 'bin', 'wrangler.js');

function parseArgs(argv) {
  const opts = {
    tokenFile: path.join(root, 'scripts', 'cloudflare-api-token.json'),
    skipBuild: false,
    skipPages: process.env.HAILUO_SKIP_PAGES === '1',
    dryRun: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--token-file' && argv[i + 1]) opts.tokenFile = path.resolve(argv[++i]);
    else if (argv[i] === '--skip-build') opts.skipBuild = true;
    else if (argv[i] === '--skip-pages') opts.skipPages = true;
    else if (argv[i] === '--dry-run') opts.dryRun = true;
    else if (argv[i] === '--help' || argv[i] === '-h') {
      console.log('用法：node scripts/deploy-web-only.mjs [--token-file <path>] [--skip-build] [--skip-pages] [--dry-run]');
      process.exit(0);
    } else {
      throw new Error(`未知参数：${argv[i]}`);
    }
  }
  return opts;
}

/** 用本地 token 配置构造临时 state，复用 CI 的 Pages 绑定 PATCH（含 WEB_WORKER Service Binding）。 */
function patchPagesBindingsFromConfig(config, { env, pagesProject, webWorkerName }) {
  const statePath = path.join(root, 'scripts', '.tmp-pages-patch-state.json');
  const state = {
    account_id: env.CLOUDFLARE_ACCOUNT_ID,
    PAGES_PROJECT_NAME: pagesProject,
    WEB_WORKER_NAME: webWorkerName,
    WORKER_A_NAME: config.WORKER_A_NAME,
    WORKER_B_NAME: config.WORKER_B_NAME,
    urls: { worker_b_url: env.PUBLIC_WORKER_B_URL },
    kv: { STATE_KV: config.STATE_KV_ID },
    secrets: { INTERNAL_FORWARD_SECRET: config.INTERNAL_FORWARD_SECRET || '' },
    REGISTRY_URL: config.REGISTRY_URL || '',
    skip_secret_put: false,
  };
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2), 'utf8');
  try {
    run(
      'ci-patch-pages-bindings',
      process.execPath,
      ['scripts/ci-patch-pages-bindings.mjs'],
      { env: { ...env, CI_DEPLOY_STATE_PATH: statePath }, shell: false },
    );
  } finally {
    try {
      fs.unlinkSync(statePath);
    } catch {
      /* 临时文件清理失败不影响部署结果 */
    }
  }
}

function run(label, bin, args, { cwd = root, env = process.env, input, shell = false } = {}) {
  console.log(`[deploy-web-only] ${label}`);
  const r = spawnSync(bin, args, {
    cwd,
    env,
    input,
    encoding: 'utf8',
    shell,
    stdio: input !== undefined ? ['pipe', 'pipe', 'pipe'] : ['ignore', 'pipe', 'pipe'],
    maxBuffer: 32 * 1024 * 1024,
  });
  if (r.stdout) process.stdout.write(r.stdout);
  if (r.stderr) process.stderr.write(r.stderr);
  if (r.status !== 0) {
    throw new Error(`${label} failed (exit=${r.status ?? 'signal'}${r.signal ? ` signal=${r.signal}` : ''})`);
  }
}

function wranglerArgs(args) {
  return fs.existsSync(WRANGLER_JS)
    ? { bin: process.execPath, args: [WRANGLER_JS, ...args] }
    : { bin: process.platform === 'win32' ? 'npx.cmd' : 'npx', args: ['--yes', 'wrangler@4.177.0', ...args], shell: process.platform === 'win32' };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const config = JSON.parse(fs.readFileSync(opts.tokenFile, 'utf8').replace(/^\uFEFF/, ''));
  const env = {
    ...process.env,
    CI: 'true',
    CLOUDFLARE_API_TOKEN: String(config.CLOUDFLARE_API_TOKEN || ''),
    CLOUDFLARE_ACCOUNT_ID: String(config.CLOUDFLARE_ACCOUNT_ID || ''),
    PUBLIC_WORKER_B_URL: String(config.WORKER_B_URL || config.WORKER_B_HOST || '').replace(/\/+$/, ''),
    PUBLIC_REGISTRY_URL: String(config.REGISTRY_URL || '').replace(/\/+$/, ''),
  };
  if (!env.CLOUDFLARE_API_TOKEN) throw new Error('token 缺少 CLOUDFLARE_API_TOKEN');

  run('gen-owner-gateway-allowlist', process.execPath, ['scripts/gen-owner-gateway-allowlist.mjs'], { env });
  if (!opts.skipBuild) {
    run('build web', process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', 'build', '--workspace=web'], { env, shell: process.platform === 'win32' });
  }

  const values = resolveWebWorkerPatchValues(config);
  const tomlPath = DEFAULT_WEB_WORKER_TOML;
  const originalToml = fs.readFileSync(tomlPath, 'utf8');
  fs.writeFileSync(tomlPath, patchWebWorkerTomlText(originalToml, values), 'utf8');
  try {
    const deploy = wranglerArgs([
      'deploy',
      '--env',
      'production',
      '--config',
      'web/wrangler.toml',
      ...(opts.dryRun ? ['--dry-run'] : []),
    ]);
    run('wrangler deploy web worker', deploy.bin, deploy.args, { env, shell: Boolean(deploy.shell) });

    if (!opts.dryRun) {
      const secret = String(config.INTERNAL_FORWARD_SECRET || '').trim();
      if (!secret) {
        console.warn('[deploy-web-only] 警告：token 缺少 INTERNAL_FORWARD_SECRET，站主网关会返回 503');
      } else {
        const put = wranglerArgs([
          'secret',
          'put',
          'INTERNAL_FORWARD_SECRET',
          '--env',
          'production',
          '--config',
          'web/wrangler.toml',
        ]);
        run('wrangler secret put INTERNAL_FORWARD_SECRET', put.bin, put.args, {
          env,
          input: secret,
          shell: Boolean(put.shell),
        });
      }
      try {
        const { webUrl } = await resolveDeployUrlsFromConfig(config);
        console.log(`\nWeb Worker deploy OK: ${values.workerName}`);
        console.log(`Web URL: ${webUrl}`);
      } catch (err) {
        console.warn(`[deploy-web-only] 解析 workers.dev URL 失败（不阻塞部署）：${err?.message || err}`);
        console.log(`\nWeb Worker deploy OK: ${values.workerName}`);
      }

      // P2W-DUAL-WEB-1：默认同时更新 Pages 双入口（同 dist + Pages Functions）。
      if (opts.skipPages) {
        console.log('[deploy-web-only] --skip-pages / HAILUO_SKIP_PAGES=1：跳过 Pages 同步');
      } else {
        const pagesProject = String(config.PAGES_PROJECT_NAME || config.WEB_WORKER_NAME || values.workerName).trim();
        if (!config.PAGES_PROJECT_NAME) {
          throw new Error('token 缺少 PAGES_PROJECT_NAME，无法同步 Pages 双入口（可加 --skip-pages 跳过）');
        }
        run(
          'ensure-pages-project',
          process.execPath,
          ['scripts/ensure-pages-project.mjs', '--token-file', opts.tokenFile],
          { env, shell: false },
        );
        patchPagesBindingsFromConfig(config, { env, pagesProject, webWorkerName: values.workerName });
        const branch = String(config.PAGES_BRANCH || 'main').trim() || 'main';
        const pagesDeploy = wranglerArgs([
          'pages',
          'deploy',
          'dist',
          '--project-name',
          pagesProject,
          '--branch',
          branch,
          '--commit-dirty=true',
          '--commit-message',
          'local-dual-web',
        ]);
        run('wrangler pages deploy', pagesDeploy.bin, pagesDeploy.args, {
          cwd: path.join(root, 'web'),
          env,
          shell: Boolean(pagesDeploy.shell),
        });
        console.log(`Pages URL: https://${pagesProject}.pages.dev`);
        console.log('双 Web 入口已同步：Web Worker + Pages');
      }
      console.log('需要时运行 npm run restore:wrangler-placeholders 还原 web/wrangler.toml 占位。');
    } else {
      console.log(`\n[deploy-web-only] dry-run OK: ${values.workerName}`);
    }
  } finally {
    // 不在 finally 自动还原：由 deploy-all Phase 7 / restore:wrangler-placeholders 统一备份 .bak 并还原；
    // 失败时也保留现场便于排查，调用方应执行 restore:wrangler-placeholders。
  }
}

main().catch((err) => {
  console.error(`[deploy-web-only] 失败：${err instanceof Error ? err.message : err}`);
  process.exit(1);
});
