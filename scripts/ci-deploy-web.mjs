#!/usr/bin/env node
/**
 * P2W-M4-2 + P2W-DUAL-WEB-1：CI / Workers Builds 同时部署 Web Worker（Static Assets + Owner Gateway）
 * 与 Cloudflare Pages（同一份 dist + Pages Functions 双 Web 入口）。
 *
 * 流程：读 state → patch web/wrangler.toml →（可选）build web → deploy Web Worker
 *       → wrangler secret put INTERNAL_FORWARD_SECRET → redeploy 验证
 *       → 确保 Pages 项目存在 → PATCH Pages 绑定（含 WEB_WORKER）→ wrangler pages deploy dist。
 * 适配 Workers Builds（npm run deploy:ci）与 GitHub Actions deploy-web job。
 *
 * 用法：node scripts/ci-deploy-web.mjs [--skip-build] [--skip-pages] [--state <path>]
 */
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { adaptWranglerAuthForGlobalKey } from './ci-ensure-cf-credentials.mjs';
import { patchWebWorkerTomlText } from './patch-web-worker-toml.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WRANGLER_PKG = 'wrangler@4.177.0';

adaptWranglerAuthForGlobalKey();

function die(msg, code = 2) {
  console.error(`错误：${msg}`);
  process.exit(code);
}

function parseArgs(argv) {
  const opts = {
    skipBuild: false,
    skipPages: process.env.HAILUO_SKIP_PAGES === '1',
    statePath: process.env.CI_DEPLOY_STATE_PATH || path.join(root, 'scripts', '.ci-deploy-state.json'),
  };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--skip-build') opts.skipBuild = true;
    else if (argv[i] === '--skip-pages') opts.skipPages = true;
    else if (argv[i] === '--state' && argv[i + 1]) opts.statePath = path.resolve(argv[++i]);
    else if (argv[i] === '--help' || argv[i] === '-h') {
      console.log('用法：node scripts/ci-deploy-web.mjs [--skip-build] [--skip-pages] [--state <path>]');
      process.exit(0);
    } else if (argv[i] !== '') {
      die(`未知参数：${argv[i]}`);
    }
  }
  return opts;
}

function run(label, bin, args, { input, cwd = root, env = process.env } = {}) {
  console.log(`\n── ${label} ──`);
  const isWin = process.platform === 'win32';
  const finalBin = isWin && bin === 'npx' ? 'npx.cmd' : isWin && bin === 'npm' ? 'npm.cmd' : bin;
  const r = spawnSync(finalBin, args, {
    cwd,
    encoding: 'utf8',
    env: { ...env, CI: 'true' },
    shell: isWin,
    stdio: input === undefined ? 'inherit' : ['pipe', 'inherit', 'inherit'],
    input,
  });
  if ((r.status ?? 1) !== 0) die(`${label} 失败（exit ${r.status ?? 'signal'}）`);
}

function runWrangler(args, opts = {}) {
  run(`wrangler ${args.join(' ')}`, 'npx', ['--yes', WRANGLER_PKG, ...args], opts);
}

/**
 * P2W-M7-FIX：升级现有节点时 bootstrap 为「保留线上 Secrets」会把 state.secrets.INTERNAL_FORWARD_SECRET 置空；
 * Web Worker 是新 Worker 必须显式注入同值密钥。自愈时生成新值并同步 A/B/Web 三端；
 * 旧 Pages 回滚项目也 best-effort 同步同一值，避免回滚后登录 503。
 */
async function syncLegacyPagesInternalForwardSecret({ accountId, projectName, secret, env }) {
  if (!accountId || !projectName) return { skipped: true, reason: 'missing project/account' };
  const token = String(env.CLOUDFLARE_API_TOKEN || '').trim();
  const key = String(env.CLOUDFLARE_API_KEY || env.CLOUDFLARE_GLOBAL_API_KEY || '').trim();
  const email = String(env.CLOUDFLARE_EMAIL || '').trim();
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  else if (key && email) {
    headers['X-Auth-Email'] = email;
    headers['X-Auth-Key'] = key;
  } else {
    return { skipped: true, reason: 'no Pages API auth' };
  }
  const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/pages/projects/${encodeURIComponent(projectName)}`;
  const res = await fetch(url, { headers });
  const data = await res.json().catch(() => ({}));
  if (!data.success) {
    const code = data.errors?.[0]?.code;
    if (res.status === 404 || code === 8000007) return { skipped: true, reason: 'legacy pages project not found' };
    throw new Error(`GET Pages failed http=${res.status} code=${code ?? 'n/a'}`);
  }
  const project = data.result || {};
  const prod = project.deployment_configs?.production || {};
  const preview = project.deployment_configs?.preview || {};
  const envVars = {};
  for (const [k, raw] of Object.entries(prod.env_vars || {})) {
    if (!raw || typeof raw !== 'object') continue;
    if (raw.type === 'secret_text' && (raw.value == null || String(raw.value).length === 0)) continue;
    envVars[k] = raw;
  }
  envVars.INTERNAL_FORWARD_SECRET = { type: 'secret_text', value: secret };
  const failOpen =
    typeof prod.fail_open === 'boolean'
      ? prod.fail_open
      : typeof preview.fail_open === 'boolean'
        ? preview.fail_open
        : false;
  const body = {
    deployment_configs: {
      ...project.deployment_configs,
      production: { ...prod, env_vars: envVars, fail_open: failOpen },
      preview: { ...preview, fail_open: failOpen },
    },
  };
  const patch = await fetch(url, { method: 'PATCH', headers, body: JSON.stringify(body) });
  const pdata = await patch.json().catch(() => ({}));
  if (!pdata.success) {
    throw new Error(`PATCH Pages failed http=${patch.status} code=${pdata.errors?.[0]?.code ?? 'n/a'}`);
  }
  return { updated: true };
}

function buildPagesApiHeaders(env) {
  const token = String(env.CLOUDFLARE_API_TOKEN || '').trim();
  const key = String(env.CLOUDFLARE_API_KEY || env.CLOUDFLARE_GLOBAL_API_KEY || '').trim();
  const email = String(env.CLOUDFLARE_EMAIL || '').trim();
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  else if (key && email) {
    headers['X-Auth-Email'] = email;
    headers['X-Auth-Key'] = key;
  } else {
    return null;
  }
  return headers;
}

/** 双 Web 入口：Pages 项目不存在时创建（与 Web Worker 同名），已有则复用。 */
async function ensurePagesProject({ accountId, projectName, env }) {
  if (!accountId || !projectName) throw new Error('ensurePagesProject 缺少 accountId/projectName');
  const headers = buildPagesApiHeaders(env);
  if (!headers) throw new Error('no Pages API auth');
  const base = `https://api.cloudflare.com/client/v4/accounts/${accountId}/pages/projects`;
  const getRes = await fetch(`${base}/${encodeURIComponent(projectName)}`, { headers });
  const getData = await getRes.json().catch(() => ({}));
  if (getData.success) return { created: false };
  const code = getData.errors?.[0]?.code;
  if (!(getRes.status === 404 || code === 8000007)) {
    throw new Error(`GET Pages failed http=${getRes.status} code=${code ?? 'n/a'}`);
  }
  const createRes = await fetch(base, {
    method: 'POST',
    headers,
    body: JSON.stringify({ name: projectName, production_branch: 'main' }),
  });
  const createData = await createRes.json().catch(() => ({}));
  if (!createData.success) {
    throw new Error(
      `create Pages failed http=${createRes.status} code=${createData.errors?.[0]?.code ?? 'n/a'}`,
    );
  }
  return { created: true };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!fs.existsSync(opts.statePath)) die(`缺少状态文件 ${opts.statePath}`);
  let state;
  try {
    state = JSON.parse(fs.readFileSync(opts.statePath, 'utf8').replace(/^\uFEFF/, ''));
  } catch (err) {
    die(`解析状态文件失败：${err?.message || err}`);
  }

  const workerBUrl = String(state.urls?.worker_b_url || '').trim().replace(/\/+$/, '');
  const workerName = String(state.WEB_WORKER_NAME || state.PAGES_PROJECT_NAME || '').trim();
  const accountId = String(process.env.CLOUDFLARE_ACCOUNT_ID || state.account_id || '').trim();
  const stateKvId = String(state.kv?.STATE_KV || '').trim();
  let internalForwardSecret = String(state.secrets?.INTERNAL_FORWARD_SECRET || '').trim();
  const registryUrl = String(
    process.env.REGISTRY_URL || state.REGISTRY_URL || 'https://hailuo-registry.allovo.eu.org',
  )
    .trim()
    .replace(/\/+$/, '');

  if (!workerName) die('state 缺少 WEB_WORKER_NAME / PAGES_PROJECT_NAME');
  if (!workerBUrl) die('state.urls.worker_b_url 为空（finalize 未写入）');
  if (!accountId) die('缺少 CLOUDFLARE_ACCOUNT_ID（env 或 state.account_id）');
  if (!stateKvId) die('state.kv.STATE_KV 为空');

  const env = {
    ...process.env,
    CLOUDFLARE_ACCOUNT_ID: accountId,
    PUBLIC_WORKER_B_URL: workerBUrl,
    PUBLIC_REGISTRY_URL: registryUrl,
    HAILUO_DEPLOY_STRICT: process.env.HAILUO_DEPLOY_STRICT || '1',
  };

  console.log('\n════ CI：部署 Web Worker（Static Assets + Owner Gateway）════\n');
  console.log(`  Web Worker = ${workerName}`);
  console.log(`  Worker B   = ${workerBUrl}`);

  // 回填 web/wrangler.toml（幂等；finalize 已写过时保持一致）
  const webTomlPath = path.join(root, 'web', 'wrangler.toml');
  if (!fs.existsSync(webTomlPath)) die('web/wrangler.toml 不存在');
  fs.writeFileSync(
    webTomlPath,
    patchWebWorkerTomlText(fs.readFileSync(webTomlPath, 'utf8'), {
      workerName,
      workerAName: state.WORKER_A_NAME,
      workerBName: state.WORKER_B_NAME,
      stateKvId,
      workerBUrl,
      registryUrl,
    }),
    'utf8',
  );

  if (!opts.skipBuild) {
    run('gen-owner-gateway-allowlist', process.execPath, ['scripts/gen-owner-gateway-allowlist.mjs'], { env });
    run('build web', 'npm', ['run', 'build', '--workspace=web'], { env });
  } else {
    console.log('  ↷ --skip-build：使用前序步骤构建的 web/dist');
  }

  // P2W-M7-FIX：升级节点保留线上 Secrets 时 state 不带 INTERNAL_FORWARD_SECRET；
  // Web Worker 是新 Worker，必须自愈生成同值并同步 Worker A/B（及旧 Pages 回滚项目）。
  if (!internalForwardSecret) {
    internalForwardSecret = randomBytes(32).toString('hex');
    console.log(
      '  ⚠ state.secrets.INTERNAL_FORWARD_SECRET 为空（升级保留线上 Secrets）：生成新值并同步 Worker A / Worker B / 旧 Pages',
    );
    runWrangler(
      ['secret', 'put', 'INTERNAL_FORWARD_SECRET', '--env', 'production', '--config', 'apps/worker-a/wrangler.toml'],
      { env, input: internalForwardSecret },
    );
    runWrangler(
      ['secret', 'put', 'INTERNAL_FORWARD_SECRET', '--env', 'production', '--config', 'apps/worker-b/wrangler.toml'],
      { env, input: internalForwardSecret },
    );
    state.secrets = { ...(state.secrets || {}), INTERNAL_FORWARD_SECRET: internalForwardSecret };
    try {
      fs.writeFileSync(opts.statePath, JSON.stringify(state, null, 2) + '\n', 'utf8');
    } catch (err) {
      console.warn(`  ⚠ 写回 state.secrets 失败（继续）：${err?.message || err}`);
    }
    const legacyPagesProject = String(state.PAGES_PROJECT_NAME || workerName || '').trim();
    try {
      const healed = await syncLegacyPagesInternalForwardSecret({
        accountId,
        projectName: legacyPagesProject,
        secret: internalForwardSecret,
        env,
      });
      if (healed.updated) console.log('  ✓ 旧 Pages 回滚项目 INTERNAL_FORWARD_SECRET 已同步');
      else console.log(`  ↷ 旧 Pages 回滚项目未同步：${healed.reason}`);
    } catch (err) {
      console.warn(`  ⚠ 旧 Pages 回滚项目同步 INTERNAL_FORWARD_SECRET 失败（不阻塞）：${err?.message || err}`);
    }
  }

  // 1) 先 ensure Worker 存在（secret put 要求 Worker 已部署）
  runWrangler(['deploy', '--env', 'production', '--config', 'web/wrangler.toml'], { env });
  // 2) 注入站主 Gateway HMAC 密钥（与 Worker A/B 的 INTERNAL_FORWARD_SECRET 同值）
  runWrangler(
    ['secret', 'put', 'INTERNAL_FORWARD_SECRET', '--env', 'production', '--config', 'web/wrangler.toml'],
    { env, input: internalForwardSecret },
  );
  // 3) secret put 后再次 deploy，确保静态资源与绑定/密钥版本一致可验证
  runWrangler(['deploy', '--env', 'production', '--config', 'web/wrangler.toml'], { env });

  const webUrl =
    state.urls?.web_url || `https://${workerName}.workers.dev`;
  console.log(`\n✓ Web Worker 部署完成：${webUrl}`);

  // P2W-DUAL-WEB-1：默认同时部署 Pages（中国大陆 many regions 可访问 pages.dev，workers.dev 不稳）。
  if (opts.skipPages) {
    console.log('  ↷ --skip-pages / HAILUO_SKIP_PAGES=1：跳过 Pages 双入口部署\n');
    return;
  }
  const pagesProject = String(state.PAGES_PROJECT_NAME || workerName || '').trim();
  if (!pagesProject) die('state 缺少 PAGES_PROJECT_NAME / WEB_WORKER_NAME，无法部署 Pages');
  state.PAGES_PROJECT_NAME = pagesProject;
  state.WEB_WORKER_NAME = workerName;
  try {
    fs.writeFileSync(opts.statePath, JSON.stringify(state, null, 2) + '\n', 'utf8');
  } catch (err) {
    console.warn(`  ⚠ 写回 state.PAGES_PROJECT_NAME 失败（继续）：${err?.message || err}`);
  }
  const ensured = await ensurePagesProject({ accountId, projectName: pagesProject, env });
  console.log(
    ensured.created
      ? `  ✓ 已创建 Pages 项目：${pagesProject}`
      : `  ✓ Pages 项目已存在：${pagesProject}`,
  );
  // 先 PATCH Pages 绑定 / 环境变量，再上传同一份 dist + web/functions。
  run('ci-patch-pages-bindings', process.execPath, ['scripts/ci-patch-pages-bindings.mjs'], { env });
  run(
    'wrangler pages deploy',
    'npx',
    [
      '--yes',
      WRANGLER_PKG,
      'pages',
      'deploy',
      'dist',
      '--project-name',
      pagesProject,
      '--branch',
      'main',
      '--commit-dirty=true',
      '--commit-message',
      `ci-dual-web-${workerName}`,
    ],
    { cwd: path.join(root, 'web'), env },
  );
  console.log(`\n✓ Pages 部署完成：https://${pagesProject}.pages.dev`);
  console.log('  双 Web 入口已同步：Worker（workers.dev）+ Pages（pages.dev）\n');
}

main().catch((err) => {
  console.error(`[ci-deploy-web] 失败：${err instanceof Error ? err.message : err}`);
  process.exit(2);
});
