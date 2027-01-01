# 海螺节点（Hailuome）— 自托管的去中心化社交网络

[简体中文](./README.md) | [English](./README.en.md)

> **让你的个人社交节点，运行在你自己的 Cloudflare 账号里。**
>
> 海螺节点（Hailuome）是一套面向个人和独立社区的**去中心化社交网络**方案，也是一个无需自己维护 VPS 的**自托管社交平台**：在 Cloudflare Workers 上运行 Worker A（私密写层）+ Worker B（公开读层）+ Web Worker（Static Assets 静态前端 + Owner Gateway），用 D1 / KV 保存你的帖子、关注、私信与群聊数据。它相当于一个由你掌控的**私有社交服务器**，也是可直接部署的 **Serverless 社交网络** 节点。
>
> 所有数据都在你自己的 Cloudflare 账号里，项目创建者无法访问。

- **数据自主**：帖子、关注、私信、群聊等数据存在你的 Cloudflare D1 / KV 中。
- **私信与群聊端到端加密**：私信和群聊消息内容在浏览器端加密，服务端只做转发与存储密文。
- **读写分离**：Worker A 处理本人写入与鉴权，公网地址永不暴露；Worker B 是粉丝和其他节点唯一的公开读入口。
- **低运维门槛**：基于 Cloudflare Workers + D1 + KV 的 Serverless 架构（Web 前端由 Web Worker Static Assets 与同名 Pages 双入口同步托管，中国大陆优先用 `pages.dev`），不需要自己维护 Linux 服务器（需要配置 GitHub 与 Cloudflare）。
- **开源可扩展**：AGPL-3.0-only 开源，欢迎参与测试、部署与改进。

---

## 在线体验与官网

- **在线体验节点（5da477）**：[https://hailuo-web-5da477-67d8947e7678d16c63786f498d09.pages.dev/](https://hailuo-web-5da477-67d8947e7678d16c63786f498d09.pages.dev/)
- **体验节点 登录名：admin123456   密码:admin123456@**
- **安卓客户端（Android APK）**：[下载最新版 APK](https://github.com/tsjworldcode/hailuo-android/releases/latest)（Android 10 及以上，[源码](https://github.com/tsjworldcode/hailuo-android)）
- **官方网站**：[https://ava1314.eu.org/](https://ava1314.eu.org/) / [https://hailuome.pages.dev/](https://hailuome.pages.dev/)

> 在线节点仅使用原站主账号密码登录，不提供公开试用或访客账号。

---

## 界面预览

<p align="center">
  <a href="https://github.com/tsjworldcode/hailuome/blob/main/docs/images/login.png">
    <img src="https://raw.githubusercontent.com/tsjworldcode/hailuome/main/docs/images/login.png" alt="海螺节点站主登录界面 — 自托管社交平台" width="340" />
  </a>
  &nbsp;&nbsp;
  <a href="https://github.com/tsjworldcode/hailuome/blob/main/docs/images/login.en.png">
    <img src="https://raw.githubusercontent.com/tsjworldcode/hailuome/main/docs/images/login.en.png" alt="Hailuome English owner login — self-hosted social node" width="340" />
  </a>
</p>

<p align="center">
  <a href="https://github.com/tsjworldcode/hailuome/blob/main/docs/images/home.png">
    <img src="https://raw.githubusercontent.com/tsjworldcode/hailuome/main/docs/images/home.png" alt="海螺节点首页信息流 — 去中心化社交网络时间线" width="880" />
  </a>
</p>

<p align="center"><sub>中文登录页 / English login / 首页信息流（点击图片查看原图）</sub></p>

> 截图来自实际运行的节点，界面以当前版本为准。

---

## 功能一览

| 分类 | 能力 |
|---|---|
| 核心社交 | 发帖 / 编辑 / 删帖（文字 + 图片）、关注 / 取关、时间线、点赞、回复、书签、草稿、离线与 PWA |
| 私密通信 | 互粉私信端到端加密、群聊端到端加密（Gossip 树转发）、群成员与审批管理、1:1 语音通话（WebRTC，可选 Cloudflare TURN） |
| 隐私与访问控制 | 五档读帖保护（`public-read` / `token-required` / `following-only` / `mutual-only` / `owner-only`）、黑名单、Token 吊销、TOTP 二次验证 |
| 数据与安全 | 帖子 Ed25519 签名、粉丝 Token 24h TTL 与吊销、Worker A 不暴露公网、节点搬家导出 / 导入 |
| 自主管理 | 私有笔记（仅站主可见，可选 E2EE）、兴趣重排与「为什么推荐」、媒体存储路由（KV / R2 / B2 / Filebase） |
| 发现与互联 | 通过海螺注册中心注册节点、精确 lookup、daily-sync、官方帖与全局黑名单下发；节点之间直接读取对方 Worker B |

> 端到端加密覆盖私信与群聊消息内容；服务端只转发和存储密文。项目尚未完成第三方独立安全审计，详见[安全与隐私](#安全与隐私)。

---

## 架构与信任边界

```mermaid
flowchart LR
  Owner[站主浏览器] --> Web[Web Worker Static Assets / Owner Gateway]
  Web -->|Service Binding + HMAC| A[Worker A 私密写层]
  A --> D1[(D1 权威数据)]
  A --> KV1[(KV 缓存 / 状态)]
  A -->|签名请求| Registry[海螺注册中心]

  Follower[粉丝 / 其他节点] --> B[Worker B 公开读层]
  B --> KV2[(posts / images / state KV)]
  B -->|校验 Ed25519 Token| B
  OtherNode[其他节点] --> B
```

- **Worker A 是私密写层**：只处理站主本人的登录、发帖、关注、Token 签发、黑名单等写操作，地址不写入公开文档、CORS 或注册中心；站主 Web 写请求经 Web Worker Owner Gateway + Service Binding + HMAC v3 回到 Worker A。
- **Worker B 是唯一公开入口**：粉丝和其他节点只访问 Worker B 读取帖子、图片和状态；Worker B 不绑定 D1。
- **注册中心是外部依赖**：负责节点目录、注册、lookup、官方内容下发等，不保存节点帖子的权威副本；节点之间读取内容直连对方 Worker B。
- **不是 ActivityPub**：当前不是 ActivityPub / AT Protocol 实现，默认不与 Mastodon、Bluesky 互通。
- **不是“完全没有中心化依赖”**：节点通过海螺注册中心和节点协议互联；注册中心不可用时，节点本地数据与节点间直连读取仍保留，但发现、登记等能力会受影响。

---

## 快速部署（GitHub Actions）

首次部署请使用 **GitHub Actions**：它会自动创建 D1 / KV，并部署 Worker A、Worker B、Web Worker（Static Assets + Owner Gateway）与同名 Pages 双 Web 入口（同一份前端同时发布到 `workers.dev` 与 `pages.dev`，中国大陆优先使用 `pages.dev`）。按钮式一键部署不会创建这些资源，首次部署会失败。

### 账号资源清单与准备（部署前必读）

单个海螺节点会在你的 Cloudflare 账号里创建并长期占用以下资源：

| 资源 | 节点占用 | Free 账号上限 | 说明 |
|---|---|---|---|
| D1 物理库 | **6 个**（`IDENTITY_DB` / `GOVERNANCE_DB` / `CONTENT_DB` / `DB_IMPORT` / `MESSAGING_DB` / `MESSAGING_SHARD_1`） | 10 个/账号 | 节点占 **6/10**，只剩 4 个库位 |
| KV namespace | **3 个**（`POSTS_CACHE_KV` / `IMAGE_KV` / `STATE_KV`） | — | 存放帖子缓存、图片（默认）与节点状态 |
| R2 媒体桶（可选） | **1 个**（`hailuo-node-media-{组码}`） | 约 10 GB/月存储 | 部署时自动探测：有 **Workers R2 Storage Edit** 权限就创建/复用桶并绑定 `HAILUO_IMAGE_R2`；无权限或建桶失败自动跳过，图片继续走 `IMAGE_KV`（`SKIP_R2=1` 可显式跳过） |
| Worker | **3 个**（Worker A 私密写层 + Worker B 公开读层 + Web Worker 静态资源与 Owner Gateway） | — | 账号尚无 `workers.dev` 子域时会自动注册一个；Web Worker 与 Pages 同名，提供双 Web 入口 |
| Pages | **1 个**（与 Web Worker 同名，双 Web 入口；`pages.dev`） | — | 每次部署与 Web Worker 同步发布同一份前端；中国大陆优先使用 `pages.dev`，封面代理经 `WEB_WORKER` Service Binding 复用 |
| Cron 触发器 | **1 条**（Worker A：`* * * * *`） | 5 条/账号 | 节点占 **1/5**，只剩 4 条槽位 |

> ⚠️ 以下是**账号级共享**配额，账号里已有的其它 Worker / D1 / KV / R2 / Pages / Cron 都会和本节点一起消耗：
> - **D1 物理库 10 个/账号**：节点占 6 个，剩 **4 个**；
> - **Cron 槽位 5 条/账号**：节点占 1 条，剩 **4 条**；
> - **Workers 请求 100,000 次/天**（Worker A + Worker B + Web Worker 合计）；
> - **D1 行写 100,000 行/天、行读 5,000,000 行/天**（账号内全部 D1 合计）；
> - **KV 写入 1,000 次/天**（账号内全部 KV 合计，是核心约束）；
> - **R2 存储约 10 GB/月**（可选；使用 R2 媒体桶时计入，超出按量计费）。

**建议使用不含其它项目的 Cloudflare 账号**（例如全新空账号）部署；如果复用已有账号，请先确认：**剩余 D1 库位 ≥4、Cron 槽位 ≥4、KV 写入未被其它项目占用**。官方注册中心（`hailuo-registry`）必须部署在**另一个** Cloudflare 账号，不要和本节点同账号。

### 你需要准备

- 一个 **GitHub 账号**（Fork 本仓库）
- 一个 **Cloudflare 账号**（Free Tier 即可；**建议使用不含其它项目的新账号，或确认剩余 D1 库位 ≥4、Cron 槽位 ≥4、KV 写入未被其它项目占用**；且必须与官方注册中心账号分开，避免共享免费额度与权限边界）
- 一个 Cloudflare API Token：权限至少包含 **Edit Cloudflare Workers**、**D1 Edit**、**Workers KV Storage Edit**、**Cloudflare Pages Edit**、**Account Settings Read**；如需自动创建 TURN Key，再加 **Realtime Admin**；可选再加 **Workers R2 Storage Edit**——有权限时部署脚本会自动创建并绑定 `hailuo-node-media-*` 媒体桶，没有权限也会正常部署（自动跳过建桶，图片继续走 KV）

### 五步部署

1. **Fork 本仓库**到你的 GitHub 账号。

   > 下面两个快捷入口指向上游仓库。Fork 后请把 URL 里的 `tsjworldcode/hailuome` 换成你自己的用户名和仓库名。
   >
   > - [① 将 Cloudflare Token 添加到 Secrets](https://github.com/tsjworldcode/hailuome/settings/secrets/actions/new)
   > - [② 运行工作流程：将海螺节点部署到 Cloudflare](https://github.com/tsjworldcode/hailuome/actions/workflows/deploy.yml)

2. 在你的 fork 仓库进入 **Settings → Secrets and variables → Actions**，添加：

   | Secret | 必填 | 用途 |
   |---|---|---|
   | `CLOUDFLARE_API_TOKEN` | ✅ | Cloudflare API Token |
   | `OWNER_SEED_PASSWORD` | ✅（首次部署 / 重置） | 站主强密码：至少 8 位，且同时包含字母和数字。仅在空表首次部署时写入；已有站主平时部署不会覆盖。**忘记密码重置**：先把此 Secret 改成新强密码，再在 Run workflow 里勾选 `reset_owner_credentials`（只从 Secret 读取，不填进公开输入框）；勾选但未配置此 Secret 时自动跳过重置并按正常部署继续 |
   | `OWNER_SEED_USERNAME` | 可选 | 站主初始登录名（默认 `admin`，首次登录后必须修改用户名与密码）；重置密码时默认沿用现有用户名 |
   | `CLOUDFLARE_ACCOUNT_ID` | ✅ | Cloudflare 账号 ID（Dashboard 右侧 Account ID）；部署前请先配置 |
   | `WORKER_SECRETS_JSON` | 可选 | 自定义 Worker Secret（JSON 对象）；省略则首次自动生成 |
   | `REGISTRY_URL` | 可选 | 覆盖默认注册中心地址 |
   | `TURN_KEY_ID` / `TURN_KEY_SECRET` | 可选 | 复用已有 TURN Key；首次也可自动创建 |
   | `GH_SECRETS_TOKEN` | 可选 | 用于把自动创建的 TURN Key 写回仓库 Secrets |

3. 打开 fork 仓库的 **Actions → Deploy hailuome → Run workflow**，运行 `main` 分支。`reset_owner_credentials` 默认不勾选（重新部署不会改已有密码）；仅在忘记密码时按上面的方法更新 `OWNER_SEED_PASSWORD` Secret 后勾选重置（沿用现有用户名，仅默认 `admin` 强制改名；换 salt，旧保险箱/私信身份需重建）。
4. 等待约 10–20 分钟（首次创建资源较慢）；完成后在本次 run 底部的 **Summary** 中查看 Worker B 公开地址、Web Worker 地址、Pages 双入口地址与占位 handle。
5. 打开 Web Worker 或 Pages 地址（中国大陆优先用 `pages.dev`），用你配置的 `OWNER_SEED_USERNAME` / `OWNER_SEED_PASSWORD` 登录，然后按提示修改用户名与密码，并在设置页登记注册中心。

> **Worker A 地址不会显示在 Summary、日志或公开文档中**（私密写层，站主写请求走 Web Worker Owner Gateway → Service Binding + HMAC v3）。
>
> 首次部署完成后重复运行工作流是幂等的：已有 D1 / KV / Worker、站主凭证与线上 Secrets 不会被删除或重置（只有显式勾选 `reset_owner_credentials` 的那次会重置站主密码）。Pages 双入口每次随 Web Worker 同步发布。

完整说明与排障见 **[docs/deploy-github-actions.md](./docs/deploy-github-actions.md)**（中文）。本地 PowerShell 部署见 **[docs/部署指南.md](./docs/部署指南.md)**，技术附录见 **[docs/deploy.md](./docs/deploy.md)**。

---

## 免费额度与真实成本

以下额度为 **2026-12 核对** 的 Cloudflare Free 计划口径，实际以 [Cloudflare 官方定价页](https://developers.cloudflare.com/workers/platform/pricing/) 与账号控制台为准：

| 资源 | Free 计划额度（每日，除注明外） |
|---|---|
| Workers | 约 100,000 次请求/天；CPU 时间有限制 |
| D1 | 约 5,000,000 行读取/天、100,000 行写入/天；总存储约 5 GB（账号级） |
| KV | 约 100,000 次读取/天、1,000 次写入/天；总存储约 1 GB（账号级） |
| Pages | 静态请求与带宽免费额度；与 Web Worker 同步发布，作为中国大陆可访问的双 Web 入口 |
| R2 | 可选媒体对象存储：约 10 GB/月存储；部署脚本自动探测建桶（失败则跳过、图片走 KV）；超出免费额度按量计费 |
| TURN | 可选语音通话中继（Cloudflare Realtime TURN）：仅 1:1 语音通话双方无法直连时转发语音；部署时 Token 带 **Realtime Admin** 会自动开通，否则自动跳过并回退 STUN/host；与 SFU 共享每月约 **1,000 GB** 免费出站流量，超出约 **$0.05/GB**（2026-12 核对，以[官方定价页](https://developers.cloudflare.com/realtime/pricing/)为准） |

**部署后本节点实际占用**（账号内其它项目会一起消耗同一套免费额度）：

| 部署后占用 | 数量 | 免费上限与剩余 |
|---|---|---|
| D1 物理库 | **6 个** | 10 个/账号，剩 4 个库位 |
| KV namespace | **3 个** | — |
| R2 媒体桶（可选） | **1 个**（自动探测创建） | 约 10 GB/月存储，超出可能计费；无权限/失败时自动跳过、图片走 KV |
| Worker | **3 个**（Worker A + Worker B + Web Worker） | — |
| Pages 项目（双 Web 入口） | **1 个**（与 Web Worker 同名，自动创建/复用） | — |
| Cron 触发器 | **1 条**（Worker A） | 5 条/账号，剩 4 条槽位 |

- 本项目按 Free Tier 设计：计数、限流、会话等**每次请求写入**的数据一律走 D1，避免消耗 KV 的 1,000 次/天写入额度。
- 节点部署后会占用 **6 个 D1 物理库**（占免费上限 10 个中的 6 个）、**3 个 KV 命名空间**、**1 个 R2 媒体桶（可选，自动探测创建）**、**3 个 Worker**（A / B / Web）、**1 个 Pages 项目**（双 Web 入口）和 **1 条 Cron**（占 5 条槽位中的 1 条）。**建议使用不含其它项目的 Cloudflare 账号部署**。
- 不要将本项目理解为“永久免费、无限量”；实际成本取决于节点活跃度、是否启用可选能力。

---

## 可选能力（按需开启）

以下能力都**不是必选项**，不启用时节点仍可正常部署和运行；它们之间也互不依赖：

| 可选能力 | 用途 | 启用方式 | 费用口径 |
|---|---|---|---|
| **R2 媒体对象存储** | 存放大图、视频等媒体（小图默认在 KV） | 部署脚本自动探测：Token 带 **Workers R2 Storage Edit** 就创建/复用 `hailuo-node-media-{组码}` 桶并绑定 `HAILUO_IMAGE_R2`；否则自动跳过，图片继续走 KV（`SKIP_R2=1` 可显式跳过） | 约 10 GB/月存储免费，超出按量计费 |
| **TURN 语音中继** | 1:1 语音通话双方无法直连时由 Cloudflare Realtime TURN 转发语音（与存储无关） | Token 带 **Realtime Admin** 时部署自动创建/复用 TURN Key；否则跳过，通话回退 STUN/host | 与 SFU 共享约 1,000 GB/月免费出站，超出约 $0.05/GB；以官方定价页为准 |
| **Backblaze B2 / Filebase** | 第三方 S3 兼容对象存储，可选媒体/私有附件存储后端 | 不自动创建；需站主自行准备账号与密钥后配置（B2 五元组 / Filebase 配置） | 由对应服务商计费，不计入 Cloudflare 免费额度 |

> Queues / Durable Objects 等属于内部扩展预案，普通部署默认不启用，不会自动创建资源。

---

## 常见问题（FAQ）

**Q：海螺节点和 Mastodon / GoToSocial 有什么区别？**  
A：海螺节点运行在 Cloudflare Workers / D1 / KV 上（Web 前端由 Web Worker Static Assets 与同名 Pages 双入口同步托管，中国大陆优先用 `pages.dev`），不需要维护 VPS；采用私密写入层与公开读取层分离的架构。它不是 ActivityPub 实现，默认不与 Mastodon / Bluesky 互通。

**Q：注册中心挂了会怎样？**  
A：节点自己的数据仍保存在你的 Cloudflare 账号中，已关注节点之间的内容拉取可继续直连对方 Worker B；但新节点注册、handle lookup、官方内容与推荐等依赖注册中心的能力会受影响。自建注册中心不在本仓库范围内。

**Q：为什么不能把 Worker A 地址公开？**  
A：Worker A 是私密写层，持有站主写权限与签名密钥；公开地址会扩大攻击面并破坏读写隔离。对外只暴露 Worker B，站主写操作经 Web Worker Owner Gateway + Service Binding + HMAC 访问 Worker A。

**Q：部署要花钱吗？**  
A：基础部署面向 Cloudflare Free Tier 设计，但需要你自己的 GitHub 与 Cloudflare 账号，并受上表免费额度限制；R2、TURN 等可选能力超出免费额度可能收费。

**Q：TURN 是什么？为什么和 R2 放在一起？**  
A：TURN 是 Cloudflare Realtime 提供的 WebRTC 中继服务，只用于 1:1 语音通话——双方网络无法直连时由它转发语音；R2 是媒体对象存储，两者没有依赖关系。之前放在同一行只是因为它们都属于可选能力，现已拆成独立行。部署时 Token 带 **Realtime Admin** 会自动开通 TURN，否则自动跳过、语音回退 STUN/host，不影响部署。按 Cloudflare Realtime 官方定价页（2026-12 核对），TURN 与 SFU 共享每月约 1,000 GB 免费出站流量，超出约 $0.05/GB。

**Q：私信和群聊真的是端到端加密吗？**  
A：私信与群聊消息内容在浏览器端加密，服务端只转发与存储密文。但本项目尚未经过第三方独立安全审计，请勿将其宣传为“绝对安全”。

**Q：部署后可以搬家或导出数据吗？**  
A：支持节点搬家导出 / 导入（含安全 staging 切流流程）；具体步骤见 `docs/` 下的搬家与部署文档。

**Q：首次部署忘记设置密码怎么办？**  
A：首次部署必须在 GitHub Secrets 配置 `OWNER_SEED_PASSWORD` 强密码，否则部署会在 seed 阶段中止并提示。已部署后如忘记密码：先把 `OWNER_SEED_PASSWORD` Secret 更新为新强密码，再到 **Actions → Deploy hailuome → Run workflow** 勾选 `reset_owner_credentials`（默认不勾、仅本次生效；沿用现有用户名，仅默认 `admin` 强制改用户名；会换 salt，旧保险箱需重建、旧私信身份需重新生成）。如果勾选了 `reset_owner_credentials` 但未配置 `OWNER_SEED_PASSWORD`，本次会自动跳过密码重置并按正常部署继续，已有密码不变、不会报错中断。本地部署可用 `.\scripts\deploy-all.ps1 -ResetOwnerCredentials` 或 `.\scripts\reset-owner-login.ps1`。

---

## 安全与隐私

- Worker A 永不对外；粉丝和外部节点只读 Worker B。
- 粉丝访问使用 Ed25519 粉丝 Token（24h TTL），支持黑名单吊销；帖子带 Ed25519 签名可供验签。
- 私信与群聊内容端到端加密，服务端只做转发与存储。
- 日志与示例不写真实 IP、邮箱、Token、节点 handle 或 Worker A 地址。
- 本项目尚未完成第三方独立安全审计；请勿将设计目标等同于审计结论。
- 发现安全问题请阅读 [SECURITY.md](./SECURITY.md)，通过 GitHub Security 页面私下报告，不要开公开 Issue。

---

## 本地开发与自检

```bash
npm ci
npm run typecheck
npm run dev:worker-a     # 默认端口 8787
npm run dev:worker-b     # 默认端口 8788
npm run dev:web          # 默认端口 4321
```

本地 D1 migration（按需对对应 binding 执行）：

```bash
npm exec -- wrangler d1 migrations apply IDENTITY_DB --local --config apps/worker-a/wrangler.toml
```

公开仓带 4 条只读部署契约自检（不访问 Cloudflare）：

```bash
npm run test:deploy-github-actions
npm run test:ed25519-key-consistency
npm run test:deploy-config-consistency
npm run audit:deploy-shell-hazards
```

目录结构：

```text
apps/worker-a/     # 私密写层：发帖、关注、Token、黑名单、Cron
apps/worker-b/     # 公开读层：帖子、图片、粉丝 Token、外部节点读
web/               # Astro + Preact 前端；functions/ 是站主写层网关
packages/          # 共享库：crypto / types / utils / otel / registry-protocol
scripts/           # 部署与门禁脚本
docs/              # 部署、API 契约、排障
```

---

## 参与贡献

- 提交前请阅读 [CONTRIBUTING.md](./CONTRIBUTING.md)。
- 首次 PR 需要在模板中确认 [贡献者许可协议（CLA）](./.github/CLA.md)。
- 欢迎 Cloudflare 开发者与自托管爱好者试用、提交部署反馈与改进。

## License

本项目以 **AGPL-3.0-only** 开源，全文见 [LICENSE](./LICENSE) 与 [NOTICE](./NOTICE)。

- 自部署、修改、商用都可以，但必须遵守 AGPL。
- 把修改版作为网络服务提供时，要向该服务的用户提供对应源码（AGPL §13）。
- 闭源商用或闭源托管服务，需要单独取得[商业授权](./COMMERCIAL_LICENSE.md)。
