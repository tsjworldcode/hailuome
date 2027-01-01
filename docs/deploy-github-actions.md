# GitHub Actions 一键部署（推荐）

> **首次部署推荐本路径**：GitHub Actions 会自动创建 D1 / KV，再部署 Worker A/B 与 Web Worker（Static Assets + Owner Gateway）。  
> Cloudflare Workers Builds / Deploy 按钮**不会**自动创建这些资源，首次部署会失败；仅作背景参考 → [`deploy-workers-builds.md`](./deploy-workers-builds.md)  
> 本地 PowerShell 一键（无需 GitHub）见 [`部署指南.md`](./部署指南.md) §8  
> 官方裸 Deploy 按钮（不能自动建 D1/KV）见 [`deploy.md`](./deploy.md) §Deploy 按钮

## 为什么还有 GitHub Actions？

与 Workers Builds **共用同一套脚本**（`ci-bootstrap-resources` / `ci-deploy-all` 等价流水线）。  
差别只在凭证存放位置：

| | Workers Builds（首次部署不可用） | GitHub Actions（推荐） |
|--|------------------------|-------------------------|
| 跑在哪 | Cloudflare 构建环境 | GitHub-hosted runner |
| Token 配哪 | CF 仪表盘 Build secrets | GitHub → Settings → Secrets |

## 你需要准备什么

| 项 | 说明 |
|---|---|
| GitHub 账号 | fork [`tsjworldcode/hailuome`](https://github.com/tsjworldcode/hailuome) 到你名下 |
| Cloudflare 账号 | Free Tier 即可；**必须与官方注册中心账号分开**（见 [`deploy.md` 硬约束](./deploy.md#硬约束部署前必读--r-audit-sep-a2)） |
| API Token | 权限至少：Edit Cloudflare Workers、D1、Workers KV Storage、Cloudflare Pages Edit、Account Settings:Read（双 Web 入口需要发布 Pages） |
| Account ID | Cloudflare Dashboard 右侧 Account ID（必填，部署前配置到 Secrets） |

## 三步操作

### 1. Fork 仓库

打开上游仓库 → **Fork** → 选你的 GitHub 账号。

### 2. 配置 GitHub Secrets

在你的 fork 仓库：

**Settings → Secrets and variables → Actions → New repository secret**

| Secret 名 | 必填 | 说明 |
|---|---|---|
| `CLOUDFLARE_API_TOKEN` | ✅ | 上表 API Token |
| `CLOUDFLARE_ACCOUNT_ID` | ✅ | Cloudflare 账号 ID（Dashboard 右侧 Account ID）；部署前请先配置，避免依赖账号探测。**不要**在未配时依赖 step 级空 env 覆盖 |
| `WORKER_SECRETS_JSON` | 可选 | 若省略，首次自动生成；升级默认保留线上密钥 |
| `OWNER_SEED_USERNAME` | 可选 | 首次部署站主登录名；省略默认 `admin`，首次登录后须改用户名。**重置密码时默认沿用现有用户名**（仅在现有用户名仍是默认 `admin` 时强制下次登录改用户名） |
| `OWNER_SEED_PASSWORD` | ✅（首次部署 / 重置） | 站主强密码：至少 8 位且同时包含字母和数字。首次部署（空表）写入；已有站主平时部署自动跳过、不会覆盖已改密码。**忘记密码重置时**：先把这个 Secret 改成新密码，再手动触发并勾选 `reset_owner_credentials`。密码只从 Secret 读取，绝不会放进公开的 Run workflow 输入或日志 |
| `REGISTRY_URL` | 可选 | 覆盖默认注册中心 |
| `DEFAULT_PEERS_JSON` | 可选 | 默认节点配置（JSON：`{ "peers": [{ "worker_b_url", "handle", "display_name" }] }`）。部署时写入本节点 D1 `system_config.default_peers_json`；本节点地址命中列表时开启好友申请自动同意/回关；新节点首次部署由 Cron 自动关注并向这些节点发起好友申请。未配置时自动跳过，不影响普通部署；私有仓也可放在 `apps/worker-a/scripts/default-peers.json`（公开快照不包含该文件） |
| `TURN_KEY_ID` / `TURN_KEY_SECRET` | 可选 | 自动 TURN Key；首次部署自动创建，之后可复用。配置 `GH_SECRETS_TOKEN` 后由工作流自动写回；也可手动预置 |
| `GH_SECRETS_TOKEN` | 推荐 | PAT（classic `repo`，或 fine-grained `Secrets: Read and write`）；用于把本次 TURN Key 与 `PASSWORD_PROOF_PEPPER` 自动持久化到仓库 Secrets，避免每次部署新建 Key，并保留站主凭证校验密钥的备份 |
| `PASSWORD_PROOF_PEPPER` | 推荐 | 站主凭证校验密钥（≥32 字符）。首次部署自动生成并注入 Worker A；配置 `GH_SECRETS_TOKEN` 后由工作流写回本 Secret。**丢失会锁死站主登录**，请另外备份到密码管理器；详见 [`deploy.md`](./deploy.md)「PASSWORD_PROOF_PEPPER」 |

可选 `WORKER_SECRETS_JSON` 格式（本机生成）：

```powershell
node scripts/generate-deploy-secrets.mjs
```

输出一整行 JSON，粘贴为 Secret 值。**勿提交到 git、勿发到公开聊天。**

### 3. 运行工作流

> **push 自动部署（PUSH-AUTODEPLOY-1）**：推送到 `main` 且改动命中 `apps/**`、`web/**`、`packages/**`、`scripts/**`、`.github/workflows/deploy.yml`、`package.json`、`package-lock.json` 时，本工作流会自动部署（默认 `reset_owner_credentials=false`，不修改已有站主用户名/密码）；`docs/**`、`README*`、规则与技能等纯文档改动不触发部署。下面手动 Run workflow 仍保留，用于首次部署、忘记密码重置或主动重跑。

1. 打开 fork 仓库 → **Actions**
2. 左侧选 **Deploy hailuome**
3. **Run workflow** → 分支选 `main` → 按需勾选/不勾选 `reset_owner_credentials` → Run
   - **`reset_owner_credentials` 默认关闭**：平时不勾选 → 重新部署不会修改已有的站主用户名和密码；仅当 `owner_credentials` 表为空（首次部署）时才用 `OWNER_SEED_USERNAME` / `OWNER_SEED_PASSWORD` 写入并强制首登改用户名/密码。
   - **忘记密码要重置时**：先在 Settings → Secrets 把 `OWNER_SEED_PASSWORD` 更新为新的强密码（Secret 只写不可读；**不要**把密码填进 Run workflow 输入框），再点 **Run workflow** 勾选 `reset_owner_credentials`。本次运行会执行显式重置：沿用现有用户名（仅现有用户名为默认 `admin` 时强制下次登录改用户名），换新 salt；旧保险箱与旧私信身份密钥会失效，登录后需到「设置 → 私信与隐私」重新生成并备份私信身份。不勾选永远不会触发重置。
   - **勾选了 `reset_owner_credentials` 但未配置 `OWNER_SEED_PASSWORD` Secret**：不会更新密码，也不会让工作流失败；自动跳过重置并按正常部署（`--if-empty`）继续，已有站主用户名/密码保持不变（首次部署空表仍必须配置强密码）。此时运行日志与 Actions 运行页会输出醒目的 `⚠️ 跳过密码重置` 告警注解，并在步骤摘要（Step Summary）里显示本次未修改密码及后续重置方法。
   - 命令行等价：`gh workflow run deploy.yml -R <owner>/<repo> --ref main`；需要重置时追加 `-f reset_owner_credentials=true`（同样要先更新 `OWNER_SEED_PASSWORD` Secret）。
4. 等待约 10～20 分钟（首次创建资源较慢）
5. 打开本次 run 底部的 **Summary**：可见 Worker B 公开地址、**Web Worker 地址**、占位 handle
6. 打开 Web Worker 地址，用你配置的 `OWNER_SEED_USERNAME` / `OWNER_SEED_PASSWORD` 登录（首次登录后强制改用户名与密码；若重置时沿用现有非 admin 用户名，则直接使用新密码登录）

> **不会**在 Summary 里显示 Worker A 地址（私密写层；站主写请求走 Web Worker Owner Gateway → Service Binding + HMAC v3）。
>
> **双 Web 入口**：迁移后恢复 Pages 与 Web Worker 同步发布（同一份 `web/dist`）；默认创建/复用同名 Pages 项目并部署 `*.pages.dev`，中国大陆可优先使用 `pages.dev`。`ci-deploy-web.mjs --skip-pages` 可临时只部署 Worker。

> **这些名字不是每次随机**：组码（如 `04c0c5`）与占位 handle（`hailuo_` + 10 位）都由 `CLOUDFLARE_ACCOUNT_ID` + `HAILUO_NODE_SLOT` 确定性派生（sha256），同账号同槽位重复部署复用同一套资源。派生细节见 [`deploy-workers-builds.md`](./deploy-workers-builds.md#部署身份怎么来的组码--占位-handle--资源名)。Summary 里新增「身份派生」一行，换账号或槽位时先看这行解释。

## 工作流做了什么

| 阶段 | 动作 |
|---|---|
| Bootstrap | **稳定身份**（同账号同槽位）+ 创建 6 D1 + 3 KV；回填 `apps/worker-a|b/wrangler.toml` 与 `web/wrangler.toml`；上传 artifact `ci-deploy-bootstrap`（state + patched toml；**必须** `include-hidden-files: true`） |
| 可选 R2 | 与 Workers Builds 相同：尝试建 `hailuo-node-media-{组码}` 并临时绑 `HAILUO_IMAGE_R2`；失败不阻断。**勿删**。`SKIP_R2=1` 可跳过 |
| Deploy Workers | 下载 bootstrap → **`ci-prepare-cf-env`** → migrations → deploy A → **seed 默认站主** → deploy B → put secrets（含 `REGISTRY_URL`）→ finalize（写 `WORKER_A_ORIGIN=Web Worker URL` 并回填 `web/wrangler.toml`）→ redeploy → 上传 `ci-deploy-final`（含 `web/wrangler.toml`） |
| Deploy Web | 下载 **final** → prepare-cf-env → build → `ci-deploy-web.mjs --skip-build`：`wrangler deploy --env production --config web/wrangler.toml` → `wrangler secret put INTERNAL_FORWARD_SECRET` → 再次 deploy 验证 → 确保 Pages 项目 → `ci-patch-pages-bindings`（含 `WEB_WORKER` Service Binding）→ `wrangler pages deploy dist` 同步发布 Pages 双入口 |
| Summary | checkout → 写 `GITHUB_STEP_SUMMARY` + 落盘 `scripts/ci-deploy-summary.md` → artifact **`hailuo-deploy-summary`**（站主可反复下载） |

> **为何 migrations / deploy 曾 10000**：Secrets 省略 `CLOUDFLARE_ACCOUNT_ID` 时，job2 若不从 state 恢复，wrangler 会调 `GET /memberships`；Account-scoped Token 常在此鉴权失败。Bootstrap 能建库是因为同 job 内已探测到 Account ID。**另**：Prepare 已把探测值写入 `$GITHUB_ENV` 后，后续 step 若再写 `CLOUDFLARE_ACCOUNT_ID: ${{ secrets.CLOUDFLARE_ACCOUNT_ID }}` 且 secret 未配，空串会盖掉已探测值（M-WORKFLOW-ENV-1）。
>
> **与本地 `deploy-all.ps1` 对齐要点**：seed 站主（首次必须 `OWNER_SEED_PASSWORD` 强密码）、`REGISTRY_URL`、Web Worker 的 `WORKER_A` / `WORKER_B` Service Binding 与 `STATE_KV`、`PUBLIC_REGISTRY_URL`；可选 Secret `REGISTRY_URL` 覆盖默认注册中心。
>
> **工具链统一**：Workflow 使用 **Node 22 + `wrangler@4.177.0`**（`web/wrangler.toml` 已启用 `run_worker_first` 数组；`/api/*` 覆盖 `/api/follower-tokens` 与 `/api/media/tickets`，不再写冗余规则）。`ci-optional-r2` 同钉 `wrangler@4.177.0`；勿裸 `npx wrangler` 以免版本漂移。
>
> **Analytics Engine / 10089**：默认 **不**开 OTEL。Bootstrap 会从 production toml **剥离** `ANALYTICS` 绑定——账号未开通 Workers Analytics Engine 时，即便 `OTEL_ENABLED=false`，带绑定的 `wrangler deploy` 仍会报 `10089`。需要指标时：先 Dashboard 开通 AE，再设 Variable/Secret `OTEL_ENABLED=true`。

脚本入口（与 Workers Builds 共用）：

| 脚本 | 用途 |
|---|---|
| `scripts/ci-deploy-all.mjs` | 本地/ Builds 统一入口（`npm run deploy:ci`）；`SKIP_WEB=1`（兼容 `SKIP_PAGES=1`）可调试跳过 Web |
| `scripts/ci-bootstrap-resources.mjs` | 身份 + 资源 + patch A/B 与 `web/wrangler.toml`（不创建 Pages） |
| `scripts/patch-wrangler-toml.mjs` / `scripts/patch-web-worker-toml.mjs` | 幂等回填 database_id / KV id / service / Web Worker 配置 |
| `scripts/ci-put-secrets.mjs` | Secret 注入（A/B） |
| `scripts/ci-apply-migrations.mjs` | 六库 migration |
| `scripts/ci-finalize-urls.mjs` | URL 写回 toml production vars 与 `web/wrangler.toml`（`WORKER_A_ORIGIN` 指向 Web Worker；勿 secret put） |
| `scripts/ci-deploy-web.mjs` | 构建/部署 Web Worker（Static Assets + Owner Gateway）与 Pages 双入口，注入 `INTERNAL_FORWARD_SECRET`；`--skip-pages` 可跳过 Pages |
| `scripts/ci-patch-pages-bindings.mjs` | 每次双入口部署前 PATCH Pages 绑定（`WORKER_A` / `WORKER_B` / `WEB_WORKER` / `STATE_KV` / 环境变量） |

状态文件：`scripts/.ci-deploy-state.json`（含密钥，**已 gitignore**，仅 CI 临时使用）。

## 重复部署安全（不会删已有数据）

同一个仓库可以反复跑部署，每次都是「先复用、缺了才建」：

- **D1 / KV / Worker A/B / Web Worker / Pages**：按名字先列举/复用；已有就复用原 ID 或原 Worker，不重建、不删除。列举失败时直接**停止部署**，绝不「猜没有」然后建一个空库/空 KV 把节点指过去。Pages 项目缺失时自动创建同名项目并发布双 Web 入口。
- **Migrations**：只 apply 还没应用的记录。若库里有业务表却没有 `d1_migrations` 记录，直接拒跑——防止重放 `DROP TABLE` / `DELETE FROM` 清掉现有数据。
- **站主凭证**：默认始终 `--if-empty`，已有站主（含你在站点里改过的用户名/密码）不会被覆盖；首次部署必须提供 `OWNER_SEED_PASSWORD` 强密码，不再使用固定默认口令。忘记密码可用 `reset_owner_credentials` 显式重置密码（默认关闭、仅本次生效；沿用现有用户名，仅默认 `admin` 强制改用户名；若勾选但未配置 `OWNER_SEED_PASSWORD` 则自动跳过重置、按正常部署继续），或手动运行 `scripts/reset-owner-login.ps1`；两者都会换 salt，旧保险箱需重建、旧私信身份需重新生成。
- **PASSWORD_PROOF_PEPPER**：线上已有值永不覆盖（缺则补、有则留）；只有本次真正注入新值时才写回 GitHub Secret。
- **Secrets**：线上已有就保留，不会重新生成覆盖。
- 唯一会变的是代码版本、URL 变量和 Web Worker 静态资源部署产物，不涉及业务数据。

## 云端部署需要本机装 wrangler 吗？

不需要。GitHub runner 上由 `npm ci` 安装仓库锁定版本的 wrangler，部署脚本直接调用 runner 内的 `node_modules/wrangler`。使用者本机有没有 wrangler 完全不影响云端部署。

## 部署后 / 升级 / FAQ

部署后步骤、升级幂等、D1 配额、Web Worker 回滚与 Pages 回滚等与推荐路径相同，见：

→ [`deploy-workers-builds.md`](./deploy-workers-builds.md)「部署后」「升级」「常见问题」

### Q：Actions 报 `CLOUDFLARE_API_TOKEN` 缺失？

Secret 必须配在**你的 fork**（不是上游仓）。名称必须完全一致（大小写敏感）。

### Q：更想少配 Secrets？

改用推荐路径 [`deploy-workers-builds.md`](./deploy-workers-builds.md)。

### Q：`Apply D1 migrations` 报 `exit=null signal=SIGTERM` / 跑到一半被杀？

不是 SQL 报错，也不是鉴权失败：wrangler 进程被外部信号终止（GitHub runner / npm 包装层回收进程时会出现）。脚本现在**直接调用仓库内 wrangler**（不再经 `npx`），并且每个库最多重试 3 次；已 apply 的 migration 会记录在 `d1_migrations`，重跑从断点继续。

**全新账号首次部署**要从空库跑完 173 条 migration（DB_IMPORT 66 + IDENTITY 49 + GOVERNANCE 29 + CONTENT 8 + MESSAGING 19 + SHARD 2），比升级已有节点慢得多；`Deploy Workers` 超时已放宽到 45 分钟，几分钟到十几分钟都属正常。

处理方式：**直接重跑一次 Deploy 工作流**即可。若连续在同一处被信号杀，再查 runner 日志与 Cloudflare 状态。

### Q：日志里全是 `create D1` / 新的 Worker 名称，是正常的吗？

**正常。** 本仓是公开的：谁填上自己账号的 `CLOUDFLARE_API_TOKEN`，就在谁自己的账号里从零部署。`bootstrap` 只按 Token 所在账号操作——找不到同名 D1/KV/Worker 就新建一整套（空库）并生成节点密钥；全新账号第一次部署必然走这条路径。Pages 项目缺失时由 Web 部署阶段自动创建同名项目（双 Web 入口）。

只有一种情况需要核对：你**以为在升级某个已有节点**，日志却是全新建库——那说明 Token 属于另一个账号（工作流不会跨账号找旧资源），换 Token 即可。

### Q：全新账号第一次部署，`bootstrap` 为什么自动注册 `workers.dev` 子域？

wrangler 在账号还没有 `workers.dev` 子域时会直接拒绝部署（CI 里不会交互式注册，错误码 10007）。`bootstrap` 会先检查子域：已有就跳过；没有就用 `hailuo-<组码>` 注册一个（被占用自动换后缀）。所以 Token 里要包含 **Workers Scripts:Edit**（含 subdomains）权限。子域名称不写进日志（Worker A 地址不公开）。

### Q：语音通话提示「未开通 TURN」/ 跨网络一边不说话？

自动 TURN 在部署时用同一枚 Cloudflare API Token 创建 Realtime TURN Key，需要 Token 额外带 **Realtime Admin** 权限。没有这枚权限时：

- 部署**不会失败**，只打印 `⚠ 自动 TURN 未开通`；
- 通话回退 STUN/host：同机/局域网通常可用，跨对称 NAT / 公司网络 / 移动网络可能单边；
- 补上 **Realtime Admin** 后重新部署一次即可，脚本会创建/复用 TURN Key 并写入 Worker A secret。

`TURN_KEY_SECRET` 只存在 Worker secret，浏览器只拿 Worker A 签发的 1 小时短期凭据；日志与响应都不会回显 Key secret。

### 部署后怎么验证自动 TURN 已生效？

1. **看 Bootstrap 日志**，应出现：

```text
════ CI Bootstrap：Cloudflare Realtime TURN ════
  ✓ 自动 TURN 创建成功（Worker A 将签发短期凭据）
```

随后 `Deploy Workers` 阶段应出现 `put TURN_KEY_ID` 与 `put TURN_KEY_SECRET`。

2. **用站主账号登录 Web Worker 站点，点一次电话**，在浏览器开发者工具 Network 里应看到：

```text
GET /api/local/rtc/turn-credentials → 200
```

响应 `enabled: true`，并包含 `turn:turn.cloudflare.com...` / `turns:turn.cloudflare.com...` 的短期 `username` 与 `credential`。响应头应为 `Cache-Control: private, no-store`。

3. **确认 relay 真正可分配**：用返回的 `iceServers` 建一个 `iceTransportPolicy: 'relay'` 的 `RTCPeerConnection`，收集到的 ICE candidate 应全部是 `typ relay`，不应出现 `typ host` 或 `typ srflx`。这一步只验证 TURN 分配；双方计时正常还需要对端接听。

> 维护者实测（2026-12-06，GitHub Actions 部署）：Bootstrap 自动创建 TURN Key 成功；接口返回 `enabled: true`（2 组 iceServers、6 个 TURN URL、短期凭据）；浏览器点「语音通话」自动请求该接口 200；relay-only 连接收集到 **12 个 relay 候选，0 个 host/srflx**。

**已知限制与持久化**：GitHub Actions 每次运行都是全新 runner，`.ci-deploy-state.json` 不会跨运行保留。为避免每次重建 TURN Key：

- 配置仓库 Secret `GH_SECRETS_TOKEN`（PAT，能写 Secrets）后，Bootstrap 结束会把 `TURN_KEY_ID` / `TURN_KEY_SECRET` 自动写回仓库 Secrets；下次部署直接复用；
- 也可以手动预置 `TURN_KEY_ID` / `TURN_KEY_SECRET`，或从部署 artifact `ci-deploy-bootstrap` 的 state 中取值后写入 Secrets；
- 未配置时仍可部署，只是每次会新建 TURN Key；旧 Key 可在 Cloudflare Realtime 面板手动清理，不影响已签发的短期凭据自然到期。

## 契约自检

```powershell
npm run test:deploy-github-actions
npm run test:deploy-config-consistency
npm run audit:deploy-shell-hazards
```

这三条已挂到 [`.github/workflows/ci.yml`](../.github/workflows/ci.yml)：`push`（main）与 `pull_request` 自动跑，改部署脚本/文档后不必再靠手动记着跑。它们只读仓库文件、做本地 dry-run，不接 Cloudflare 凭证，也不会写任何线上资源。

## 相关文档

| 文档 | 用途 |
|---|---|
| [`deploy-workers-builds.md`](./deploy-workers-builds.md) | 背景参考（首次部署不可用） |
| [`部署指南.md`](./部署指南.md) | 站主总览（含本地 PowerShell） |
| [`deploy.md`](./deploy.md) | 技术附录、冒烟、换域、搬家 |
| [`.github/workflows/deploy.yml`](../.github/workflows/deploy.yml) | 工作流定义 |

---

*M8-12 引入 Actions；P2W-M4 起 Web 入口迁移到 Web Worker（Static Assets + Owner Gateway），首次部署以 GitHub Actions 为准。*
