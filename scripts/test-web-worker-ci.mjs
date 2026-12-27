#!/usr/bin/env node
/**
 * P2W-M4：GitHub Actions / Workers Builds 迁移契约（Web Worker + Static Assets、Wrangler 4 + Node 22）。
 * 运行：npm run test:web-worker-ci
 */
import fs from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildMarkdown } from './ci-write-deploy-summary.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(join(root, rel), 'utf8');
const exists = (rel) => fs.existsSync(join(root, rel));

let passed = 0;
let failed = 0;
function check(label, ok, detail = '') {
  if (ok) {
    console.log(`  OK ${label}`);
    passed += 1;
  } else {
    console.log(`  FAIL ${label}${detail ? ` -- ${detail}` : ''}`);
    failed += 1;
  }
}

console.log('\n=== P2W-M4 Web Worker CI contract ===\n');

// 1) Wrangler 4 + Node 22 + run_worker_first 数组
const wranglerToml = read('web/wrangler.toml');
check('web/wrangler.toml 使用 run_worker_first 数组', /run_worker_first\s*=\s*\[/.test(wranglerToml));
check('web/wrangler.toml 不再包含 redundant /api 子规则', !/run_worker_first\s*=\s*\[[^\]]*"\/api\/(?:follower-tokens|media\/tickets)/.test(wranglerToml));
const deployWf = read('.github/workflows/deploy.yml');
check('deploy.yml Node 版本统一 22', (deployWf.match(/node-version:\s*'22'/g) || []).length >= 3 && !/node-version:\s*'20'/.test(deployWf));
check('deploy.yml 不再钉 wrangler@3', !/wrangler@3\./.test(deployWf) && /wrangler@4\.177\.0/.test(deployWf));
check('ci-deploy-web / ci-deploy-all / ci-bootstrap 钉 wrangler@4.177.0', ['scripts/ci-deploy-web.mjs', 'scripts/ci-deploy-all.mjs', 'scripts/ci-bootstrap-resources.mjs', 'scripts/ci-finalize-urls.mjs'].every((f) => /wrangler@4\.177\.0/.test(read(f))));
const workerAPkg = JSON.parse(read('apps/worker-a/package.json'));
const workerBPkg = JSON.parse(read('apps/worker-b/package.json'));
check('worker-a/b devDependencies wrangler 升级到 ^4.177.0', /\^4\.177\.0/.test(workerAPkg.devDependencies?.wrangler || '') && /\^4\.177\.0/.test(workerBPkg.devDependencies?.wrangler || ''));

// 2) deploy.yml：不再创建/部署 Pages；deploy-web job 走 ci-deploy-web
check('deploy.yml 无 Ensure Pages project exists 步骤', !/Ensure Pages project exists/.test(deployWf));
check('deploy.yml 无 PATCH Pages 步骤与 pages deploy', !/Patch Pages env vars/.test(deployWf) && !/pages deploy/.test(deployWf) && !/ci-patch-pages-bindings/.test(deployWf));
check('deploy.yml 包含 deploy-web job 与 Deploy Web Worker step', /^  deploy-web:/m.test(deployWf) && /- name: Deploy Web Worker/.test(deployWf) && /ci-deploy-web\.mjs --skip-build/.test(deployWf));
check('deploy-web 依赖 deploy-workers，summary 依赖 deploy-web', /deploy-web:[\s\S]{0,200}?needs:\s*deploy-workers/.test(deployWf) && /needs:\s*\[bootstrap,\s*deploy-workers,\s*deploy-web\]/.test(deployWf));
const bootArtifact = deployWf.match(/name:\s*ci-deploy-bootstrap[\s\S]*?path:\s*\|([\s\S]*?)(?:include-hidden|retention)/);
const finalArtifact = deployWf.match(/name:\s*ci-deploy-final[\s\S]*?path:\s*\|([\s\S]*?)(?:include-hidden|retention)/);
check('bootstrap artifact 包含 web/wrangler.toml', !!bootArtifact && /web\/wrangler\.toml/.test(bootArtifact[1]));
check('final artifact 包含 web/wrangler.toml', !!finalArtifact && /web\/wrangler\.toml/.test(finalArtifact[1]));
check('deploy-workers 校验 web/wrangler.toml 含 Web Worker 名', /web\/wrangler\.toml/.test(deployWf) && /webToml\.includes\(webWorkerName\)/.test(deployWf));

// 3) ci-bootstrap-resources：不再创建 Pages，回填 web/wrangler.toml + state WEB_WORKER_NAME
const boot = read('scripts/ci-bootstrap-resources.mjs');
check('ci-bootstrap 不再调用 Pages projects API', !/pages\/projects/.test(boot) && !/findOrCreatePagesProject/.test(boot));
check('ci-bootstrap 回填 web/wrangler.toml', /patchWebWorkerTomlText/.test(boot) && /webTomlPath/.test(boot) && /identity\.WEB_WORKER_NAME/.test(boot));
check('ci-bootstrap state/output 含 web_worker_name', /web_worker_name:\s*identity\.WEB_WORKER_NAME/.test(boot) && /`web_worker_name=\$\{identity\.WEB_WORKER_NAME/.test(boot));
check('ci-bootstrap 不再写 pages_project_id', !/pages_project_id/.test(boot));

// 4) ci-finalize-urls：解析 web_url、回填 web/wrangler.toml、WORKER_A_ORIGIN 指向 Web Worker
const fin = read('scripts/ci-finalize-urls.mjs');
check('ci-finalize-urls 读取 WEB_WORKER_NAME 并兼容 PAGES', /WEB_WORKER_NAME:\s*state\.WEB_WORKER_NAME \|\| state\.PAGES_PROJECT_NAME/.test(fin));
check('ci-finalize-urls 输出 state.urls.web_url 与 web_worker_name', /web_url:\s*urls\.webUrl/.test(fin) && /web_worker_name:\s*urls\.webWorkerName/.test(fin));
check('ci-finalize-urls WORKER_A_ORIGIN / WORKER_A/B origin 指向 Web Worker', /key === 'WORKER_B_URL' \? urls\.workerBUrl : urls\.webUrl/.test(fin) && /upsertTomlVar\(tomlB, 'WORKER_A_ORIGIN', urls\.webUrl\)/.test(fin));
check('ci-finalize-urls 回填 web/wrangler.toml', /patchWebWorkerTomlText/.test(fin) && /web\/wrangler\.toml/.test(fin) && /web_url=\$\{urls\.webUrl\}/.test(fin));

// 5) ci-deploy-web：ensure → deploy → secret put → redeploy；支持 --skip-build
const ciWeb = read('scripts/ci-deploy-web.mjs');
check('ci-deploy-web 存在并读取 state WEB_WORKER_NAME 兼容 PAGES', exists('scripts/ci-deploy-web.mjs') && /state\.WEB_WORKER_NAME \|\| state\.PAGES_PROJECT_NAME/.test(ciWeb));
check('ci-deploy-web 回填 web/wrangler.toml', /patchWebWorkerTomlText/.test(ciWeb) && /web\/wrangler\.toml/.test(ciWeb));
check('ci-deploy-web 注入 PUBLIC_WORKER_B_URL / PUBLIC_REGISTRY_URL / HAILUO_DEPLOY_STRICT', /PUBLIC_WORKER_B_URL:\s*workerBUrl/.test(ciWeb) && /PUBLIC_REGISTRY_URL:\s*registryUrl/.test(ciWeb) && /HAILUO_DEPLOY_STRICT/.test(ciWeb));
const deployIdx = ciWeb.indexOf("runWrangler(['deploy'");
const secretIdx = ciWeb.indexOf(
  "['secret', 'put', 'INTERNAL_FORWARD_SECRET', '--env', 'production', '--config', 'web/wrangler.toml']",
);
const redeployIdx = ciWeb.lastIndexOf("runWrangler(['deploy'");
check('ci-deploy-web 顺序：deploy → secret put INTERNAL_FORWARD_SECRET → redeploy', deployIdx >= 0 && secretIdx > deployIdx && redeployIdx > secretIdx);
check(
  'ci-deploy-web 升级保留 Secrets 时自愈生成并同步 A/B/旧 Pages',
  /randomBytes\(32\)/.test(ciWeb) &&
    /apps\/worker-a\/wrangler\.toml/.test(ciWeb) &&
    /apps\/worker-b\/wrangler\.toml/.test(ciWeb) &&
    /syncLegacyPagesInternalForwardSecret/.test(ciWeb),
);
check('ci-deploy-web 支持 --skip-build 且不传 --account-id', /--skip-build/.test(ciWeb) && !/['"]--account-id['"]/.test(ciWeb));

// 6) ci-deploy-all：SKIP_WEB + SKIP_PAGES 兼容；不再 Pages PATCH/deploy
const ciAll = read('scripts/ci-deploy-all.mjs');
check('ci-deploy-all 调 ci-deploy-web 且无 ci-patch-pages / pages deploy', /ci-deploy-web\.mjs/.test(ciAll) && !/ci-patch-pages-bindings/.test(ciAll) && !/'pages',\s*'deploy'/.test(ciAll));
check('ci-deploy-all 保留 SKIP_PAGES 兼容并新增 SKIP_WEB', /SKIP_WEB === '1'/.test(ciAll) && /SKIP_PAGES === '1'/.test(ciAll));
check('ci-deploy-all 摘要输出 Web Worker URL', /Web Worker/.test(ciAll) && /web_url/.test(ciAll));

// 7) 部署摘要：Web Worker 优先，旧 pages_url 兼容
const md = buildMarkdown({
  BOOTSTRAP_HANDLE: 'demo',
  DEPLOY_GROUP_CODE: 'abcdef',
  HAILUO_NODE_SLOT: '1',
  WORKER_B_NAME: 'hailuo-worker-b-demo',
  WEB_WORKER_NAME: 'hailuo-web-demo',
  urls: { worker_b_url: 'https://b.example.com', web_url: 'https://web.example.com' },
});
const mdLegacy = buildMarkdown({
  BOOTSTRAP_HANDLE: 'demo',
  urls: { worker_b_url: 'https://b.example.com', pages_url: 'https://legacy.pages.example.com' },
});
check('summary 展示 Web Worker URL/名并说明 Service Binding', md.includes('https://web.example.com') && md.includes('hailuo-web-demo') && /Web Worker Owner Gateway/.test(md) && /Service Binding/.test(md));
check('summary 兼容旧 state 的 pages_url 回滚值', mdLegacy.includes('https://legacy.pages.example.com') && mdLegacy.includes('Web Worker'));

// 8) 旧 Pages 回滚工具保留（M8 才删）
check('ci-patch-pages-bindings / deploy-pages-only 保留为回滚工具', exists('scripts/ci-patch-pages-bindings.mjs') && exists('scripts/deploy-pages-only.mjs'));
check('ci-patch-pages-bindings 标注 P2W-M4-3 回滚保留', /P2W-M4-3/.test(read('scripts/ci-patch-pages-bindings.mjs')));

// 9) package.json 注册测试
const pkg = JSON.parse(read('package.json'));
check('package.json 注册 test:web-worker-ci', typeof pkg.scripts?.['test:web-worker-ci'] === 'string');

// 10) P2W-DUAL-WEB-1：默认双 Web 入口（Web Worker + Pages）
const ciDeployWebSrc = read('scripts/ci-deploy-web.mjs');
const localWeb = read('scripts/deploy-web-only.mjs');
const pagesFn = read('web/functions/[[path]].js');
const patchPages = read('scripts/ci-patch-pages-bindings.mjs');
check(
  'ci-deploy-web 默认同时部署 Pages（ensurePagesProject + patch bindings + pages deploy）',
  /ensurePagesProject/.test(ciDeployWebSrc) &&
    /ci-patch-pages-bindings\.mjs/.test(ciDeployWebSrc) &&
    /'pages'[\s\S]{0,80}'deploy'[\s\S]{0,80}'dist'/.test(ciDeployWebSrc) &&
    /--skip-pages/.test(ciDeployWebSrc),
);
check(
  'deploy-web-only 默认同时部署 Pages（ensure-pages-project + patch bindings + pages deploy）',
  /ensure-pages-project\.mjs/.test(localWeb) &&
    /ci-patch-pages-bindings\.mjs/.test(localWeb) &&
    /'pages'[\s\S]{0,80}'deploy'[\s\S]{0,80}'dist'/.test(localWeb) &&
    /--skip-pages/.test(localWeb),
);
check(
  'Pages Functions /media/thumb/* 走 WEB_WORKER Service Binding，与 Worker 封面代理复用',
  /\/media\/thumb\//.test(pagesFn) && /env\?\.WEB_WORKER\?\.fetch/.test(pagesFn),
);
check('ci-patch-pages-bindings 绑定 WEB_WORKER Service Binding', /services\.WEB_WORKER\s*=/.test(patchPages));

console.log(`\npassed=${passed} failed=${failed}\n`);
process.exit(failed > 0 ? 1 : 0);
