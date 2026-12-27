#!/usr/bin/env node
/**
 * P2W-M1：Web 原生 Worker 入口契约与运行时单测（不访问网络）。
 * 验证：Owner Gateway HMAC v3 + body 预读、Worker B 代理、403 deny、ASSETS 回落、
 * allowlist 生成路径、web/wrangler.toml assets/run_worker_first 配置与 .assetsignore。
 *
 * 运行：npm run test:web-worker-entry
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(join(root, rel), 'utf8');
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

console.log('\n=== P2W-M1 Web 原生 Worker 入口 ===\n');

const workerPath = join(root, 'web/worker/index.js');
const workerSrc = read('web/worker/index.js');
const wrangler = read('web/wrangler.toml');
const assetsIgnorePath = join(root, 'web/public/.assetsignore');
const genSrc = read('scripts/gen-owner-gateway-allowlist.mjs');
const writeEnvSrc = read('web/scripts/write-deploy-env.mjs');
const allowlist = JSON.parse(read('packages/shared-utils/owner-gateway-allowlist.json'));

// §1 源码/配置契约
check('原生 Worker 入口存在且 export default fetch', /export default\s*\{/.test(workerSrc) && /async fetch\(request, env, ctx\)/.test(workerSrc));
check('不再使用 Pages context.next / context.env / context.request', !/context\.next\(/.test(workerSrc) && !/context\.env/.test(workerSrc) && !/context\.request/.test(workerSrc));
check('静态回落走 env.ASSETS.fetch(request)', /return env\.ASSETS\.fetch\(request\)/.test(workerSrc));
check('保留 Owner Gateway HMAC v3 与 body 预读', /signOwnerRequest/.test(workerSrc) && /X-Internal-Forward['"],\s*['"]hmac-v3/.test(workerSrc) && /request\.arrayBuffer\(\)/.test(workerSrc) && /body:\s*bodyBytes/.test(workerSrc));
check('保留 Worker A / Worker B Service Binding 与 STATE_KV canonical URL', /env\?\.WORKER_A|env\.WORKER_A/.test(workerSrc) && /env\.WORKER_B/.test(workerSrc) && /public:canonical_worker_b_url/.test(workerSrc));
check('保留 /api|/auth 未放行 403 JSON 拒绝', /OWNER_GATEWAY_PATH_DENIED/.test(workerSrc) && /403/.test(workerSrc));
check('Worker 配置：ASSETS 绑定 + ./dist + SPA fallback 基线', /main\s*=\s*"worker\/index\.js"/.test(wrangler) && /\[assets\]/.test(wrangler) && /directory\s*=\s*"\.\/dist"/.test(wrangler) && /binding\s*=\s*"ASSETS"/.test(wrangler) && /not_found_handling\s*=\s*"single-page-application"/.test(wrangler));
check('Worker 配置包含 production 的 WORKER_A / WORKER_B service bindings 与 STATE_KV', /\[\[env\.production\.services\]\]/.test(wrangler) && /binding\s*=\s*"WORKER_A"/.test(wrangler) && /binding\s*=\s*"WORKER_B"/.test(wrangler) && /\[\[env\.production\.kv_namespaces\]\]/.test(wrangler) && /binding\s*=\s*"STATE_KV"/.test(wrangler));
// P2W-M4-4：Wrangler 4 已切数组模式，仅网关前缀先入 Worker
check(
  'run_worker_first 为数组模式并覆盖 /api、/auth 与 public 前缀',
  /run_worker_first\s*=\s*\[/.test(wrangler) &&
    /"\/api"/.test(wrangler) &&
    /"\/api\/\*"/.test(wrangler) &&
    /"\/auth"/.test(wrangler) &&
    /"\/auth\/\*"/.test(wrangler) &&
    /"\/groups\/\*"/.test(wrangler),
);
check('run_worker_first 数组不包含裸 /groups 静态路径', !/\[\s*"\/groups"\s*,/.test(wrangler));
check('.assetsignore 排除 _routes.json 与 worker 源码', fs.existsSync(assetsIgnorePath) && /_routes\.json/.test(read('web/public/.assetsignore')));
check('allowlist 生成器输出 web/worker/_owner-allowlist.js 并保留 legacy mirror', /web\/worker\/_owner-allowlist\.js/.test(genSrc) && /legacyPagesOutPath/.test(genSrc));
check('write-deploy-env 写 worker/_worker-b-config.js 且严格模式识别 WORKERS_CI', /workerConfigPath/.test(writeEnvSrc) && /worker\/_worker-b-config\.js/.test(writeEnvSrc) && /WORKERS_CI/.test(writeEnvSrc));
check('allowlist SSOT 含 batch-delete 与 d1-storage-alert', allowlist.ownerRules.some((r) => r.path === '/api/posts/batch-delete') && allowlist.ownerRules.some((r) => r.path === '/api/local/d1-storage-alert'));

// §2 运行时 import（生成物 _worker-b-config.js 是 gitignored；测试环境缺失时临时生成）
const workerConfigPath = join(root, 'web/worker/_worker-b-config.js');
let createdConfig = false;
if (!fs.existsSync(workerConfigPath)) {
  fs.writeFileSync(workerConfigPath, 'export default { worker_b_url: "", registry_url: "" };\n', 'utf8');
  createdConfig = true;
}
try {
  const mod = await import(`${pathToFileURL(workerPath).href}?t=${Date.now()}`);
  const worker = mod.default;
  check('Worker 模块 default.fetch 可调用', typeof worker?.fetch === 'function');

  const makeEnv = () => {
    const calls = { workerA: [], workerB: [], assets: [] };
    const env = {
      INTERNAL_FORWARD_SECRET: 'test-secret',
      STATE_KV: { get: async () => '' },
      PUBLIC_WORKER_B_URL: 'https://worker-b.example.com',
      WORKER_A: {
        fetch: async (req) => {
          calls.workerA.push({ url: req.url, method: req.method, headers: Object.fromEntries(req.headers), body: req.method === 'GET' || req.method === 'HEAD' ? '' : await req.text() });
          return Response.json({ ok: true, data: { from: 'worker-a' } });
        },
      },
      WORKER_B: {
        fetch: async (req) => {
          calls.workerB.push({ url: req.url, method: req.method, headers: Object.fromEntries(req.headers) });
          return Response.json({ ok: true, service: 'worker-b' });
        },
      },
      ASSETS: {
        fetch: async (req) => {
          calls.assets.push(req.url);
          return new Response('<!doctype html>static', { status: 200, headers: { 'content-type': 'text/html' } });
        },
      },
    };
    return { env, calls };
  };

  // Owner POST → Worker A：HMAC v3 + body 预读
  {
    const { env, calls } = makeEnv();
    const bodyText = JSON.stringify({ ids: ['post_1', 'post_2'] });
    const res = await worker.fetch(
      new Request('https://web.example.com/api/posts/batch-delete', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer test-jwt',
          'CF-Connecting-IP': '203.0.113.10',
        },
        body: bodyText,
      }),
      env,
      {},
    );
    const json = await res.json();
    const call = calls.workerA[0];
    const signatureInput = `POST /api/posts/batch-delete\n${call?.headers?.['x-timestamp']}:${call?.headers?.['x-nonce']}:${call?.body}:203.0.113.10`;
    const expectedSig = crypto.createHmac('sha256', 'test-secret').update(signatureInput).digest('hex');
    check('Owner POST /api/posts/batch-delete 转发到 Worker A', res.status === 200 && json?.data?.from === 'worker-a' && call?.url === 'https://worker-a.internal/api/posts/batch-delete');
    check('Owner Gateway HMAC v3 签名正确且 body 预读一致', call?.headers?.['x-hailuo-pages-proxy'] === 'owner-gateway' && call?.headers?.['x-internal-forward'] === 'hmac-v3' && call?.headers?.['x-hailuo-client-ip'] === '203.0.113.10' && call?.headers?.['x-signature'] === expectedSig && call?.body === bodyText);
  }

  // Owner GET d1-storage-alert → Worker A
  {
    const { env, calls } = makeEnv();
    const res = await worker.fetch(new Request('https://web.example.com/api/local/d1-storage-alert', { method: 'GET', headers: { Authorization: 'Bearer test-jwt' } }), env, {});
    check('Owner GET /api/local/d1-storage-alert 转发到 Worker A', res.status === 200 && calls.workerA[0]?.url === 'https://worker-a.internal/api/local/d1-storage-alert');
  }

  // Worker B 公开读代理（优先 Service Binding）
  {
    const { env, calls } = makeEnv();
    const res = await worker.fetch(new Request('https://web.example.com/health', { method: 'GET' }), env, {});
    check('公开前缀 /health 走 WORKER_B Service Binding', res.status === 200 && calls.workerB[0]?.url === 'https://worker-b.internal/health' && calls.workerB[0]?.headers?.['x-hailuo-pages-proxy'] === 'worker-b-binding');
  }

  // EXTERNAL-VIDEO-1：YouTube 缩略图由 Worker 固定 i.ytimg.com 代理（仅小图，非视频流）
  {
    const originalFetch = globalThis.fetch;
    const upstreamCalls = [];
    globalThis.fetch = async (input, init) => {
      const target = typeof input === 'string' ? input : input?.url;
      upstreamCalls.push({ target, init });
      if (String(target).includes('/vi/dQw4w9WgXcQ/maxresdefault.jpg')) {
        return new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), {
          status: 200,
          headers: { 'content-type': 'image/jpeg' },
        });
      }
      throw new Error(`unexpected fetch ${target}`);
    };
    try {
      const { env, calls } = makeEnv();
      const ok = await worker.fetch(new Request('https://web.example.com/media/thumb/youtube/dQw4w9WgXcQ'), env, {});
      check(
        'YouTube 缩略图走固定 i.ytimg.com 并返回 image/jpeg + 长缓存',
        ok.status === 200 &&
          ok.headers.get('content-type') === 'image/jpeg' &&
          ok.headers.get('cache-control')?.includes('max-age=604800') &&
          upstreamCalls[0]?.target === 'https://i.ytimg.com/vi/dQw4w9WgXcQ/maxresdefault.jpg' &&
          calls.assets.length === 0,
      );
      const badId = await worker.fetch(new Request('https://web.example.com/media/thumb/youtube/short'), env, {});
      const j = await badId.json();
      check('非法 YouTube 缩略图 ID 返回 404 JSON', badId.status === 404 && j.error_code === 'VIDEO_THUMBNAIL_NOT_FOUND');
      const post = await worker.fetch(new Request('https://web.example.com/media/thumb/youtube/dQw4w9WgXcQ', { method: 'POST' }), env, {});
      check('缩略图端点拒绝 POST（405）', post.status === 405);
      const { env: envNoFetch } = makeEnv();
      globalThis.fetch = async () => new Response('no', { status: 404 });
      const unavailable = await worker.fetch(new Request('https://web.example.com/media/thumb/youtube/aaaaaaaaaaa'), envNoFetch, {});
      check('上游缩略图不可用时 404 fail-soft（前端回落彩色底图）', unavailable.status === 404);
    } finally {
      globalThis.fetch = originalFetch;
    }
  }

  // Vimeo / Bilibili 封面：oEmbed/API 取图地址后仍需 host 白名单校验
  {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (input) => {
      const target = typeof input === 'string' ? input : input?.url;
      const s = String(target);
      if (s.startsWith('https://vimeo.com/api/oembed.json')) {
        return Response.json({ thumbnail_url: 'https://i.vimeocdn.com/video/demo-vimeo.jpg' });
      }
      if (s === 'https://i.vimeocdn.com/video/demo-vimeo.jpg') {
        return new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), { status: 200, headers: { 'content-type': 'image/jpeg' } });
      }
      if (s.startsWith('https://api.bilibili.com/x/web-interface/view')) {
        return Response.json({ code: 0, data: { pic: 'http://i0.hdslb.com/bfs/archive/demo-bili.jpg' } });
      }
      if (s === 'https://i0.hdslb.com/bfs/archive/demo-bili.jpg') {
        return new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), { status: 200, headers: { 'content-type': 'image/jpeg' } });
      }
      throw new Error(`unexpected fetch ${s}`);
    };
    try {
      const { env } = makeEnv();
      const vimeo = await worker.fetch(new Request('https://web.example.com/media/thumb/vimeo/76979871'), env, {});
      check('Vimeo 缩略图走 oEmbed + i.vimeocdn.com 白名单', vimeo.status === 200 && vimeo.headers.get('content-type') === 'image/jpeg');
      const bili = await worker.fetch(new Request('https://web.example.com/media/thumb/bilibili/BV1xx411c7mD'), env, {});
      check('Bilibili 缩略图走 API + hdslb.com 白名单（http→https）', bili.status === 200 && bili.headers.get('content-type') === 'image/jpeg');
      const biliAv = await worker.fetch(new Request('https://web.example.com/media/thumb/bilibili/av170001'), env, {});
      check('Bilibili av 封面兼容', biliAv.status === 200);
      const bad = await worker.fetch(new Request('https://web.example.com/media/thumb/vimeo/not-a-number'), env, {});
      check('Vimeo 非数字 ID 拒绝 404', bad.status === 404);
    } finally {
      globalThis.fetch = originalFetch;
    }
  }

  // 未放行 API/Auth → 403 JSON，不落入 ASSETS
  {
    const { env, calls } = makeEnv();
    const r1 = await worker.fetch(new Request('https://web.example.com/api/unknown-baseline-probe'), env, {});
    const r2 = await worker.fetch(new Request('https://web.example.com/auth/unknown-baseline-probe'), env, {});
    const j1 = await r1.json();
    const j2 = await r2.json();
    check('未知 /api 与 /auth 返回 403 OWNER_GATEWAY_PATH_DENIED JSON', r1.status === 403 && r2.status === 403 && j1.error_code === 'OWNER_GATEWAY_PATH_DENIED' && j2.error_code === 'OWNER_GATEWAY_PATH_DENIED');
    check('未放行 API/Auth 不调用 ASSETS/WORKER_A/WORKER_B', calls.assets.length === 0 && calls.workerA.length === 0 && calls.workerB.length === 0);
  }

  // 静态路由回落 ASSETS；/groups 静态页 vs /groups/* 代理
  {
    const { env, calls } = makeEnv();
    const r1 = await worker.fetch(new Request('https://web.example.com/profile/'), env, {});
    const r2 = await worker.fetch(new Request('https://web.example.com/groups'), env, {});
    const r3 = await worker.fetch(new Request('https://web.example.com/groups/invite-accept', { method: 'GET' }), env, {});
    check('静态页回落 ASSETS.fetch', r1.status === 200 && r2.status === 200 && calls.assets.length === 2);
    check('/groups 静态页不代理；/groups/* 走 Worker B', calls.assets.includes('https://web.example.com/groups') && calls.workerB.some((c) => c.url === 'https://worker-b.internal/groups/invite-accept'));
    void r3;
  }

  // 缺失绑定/密钥 fail-closed
  {
    const { env } = makeEnv();
    delete env.WORKER_A;
    const r1 = await worker.fetch(new Request('https://web.example.com/auth/login', { method: 'POST', body: '{}' }), env, {});
    const j1 = await r1.json();
    const { env: env2 } = makeEnv();
    delete env2.INTERNAL_FORWARD_SECRET;
    const r2 = await worker.fetch(new Request('https://web.example.com/auth/login', { method: 'POST', body: '{}' }), env2, {});
    const j2 = await r2.json();
    const { env: env3 } = makeEnv();
    delete env3.ASSETS;
    const r3 = await worker.fetch(new Request('https://web.example.com/profile/'), env3, {});
    const j3 = await r3.json();
    check('缺 WORKER_A / secret / ASSETS 均 fail-closed JSON', r1.status === 503 && j1.error_code === 'OWNER_GATEWAY_BINDING_MISSING' && r2.status === 503 && j2.error_code === 'INTERNAL_FORWARD_SECRET_MISSING' && r3.status === 500 && j3.error_code === 'ASSETS_BINDING_MISSING');
  }
} finally {
  if (createdConfig) fs.rmSync(workerConfigPath, { force: true });
}

console.log(`\n通过：${passed}，失败：${failed}\n`);
process.exit(failed > 0 ? 1 : 0);
