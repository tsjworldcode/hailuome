# Hailuome · A microblog of your own

[简体中文](./README.md) · **English**

Post a photo on your site. Friends who follow you from their own Hailuome sites can see it in their timelines and reply across sites.

**Your posts live only on your own node. No other node, follower, or platform can delete them — you manage your content, and you are responsible for it.** The interface is available in Chinese and English, with light and dark themes.

## Try Hailuome without deploying

**Live demo**　<https://hailuo-web-5da477-67d8947e7678d16c63786f498d09.pages.dev/>

**Username** `admin123456`　**Password** `admin123456@`

This is a shared owner account on the demo node, with permission to post, delete posts, and change settings. Use sample content only, do not enter personal or private information, and leave the login settings unchanged. Everyone shares this account and can see your activity.

**[Deploy your site](#deploy)** · [Preview the feed](./docs/images/home.png) · [Compare options](#compare) · [Website](https://hailuome.pages.dev/en/) · [Android APK](https://github.com/tsjworldcode/hailuo-android/releases/latest)

Hailuome is an open-source, self-hosted social network. You need GitHub and Cloudflare accounts, with no VPS to maintain. The basic setup targets the free tier. Usage limits and optional service fees apply.

## Sign-in screens in Chinese and English

<p align="center">
  <a href="https://github.com/tsjworldcode/hailuome/blob/main/docs/images/login.png">
    <img src="https://raw.githubusercontent.com/tsjworldcode/hailuome/main/docs/images/login.png" alt="Hailuome Chinese owner login — self-hosted social platform" width="340" />
  </a>
  &nbsp;&nbsp;
  <a href="https://github.com/tsjworldcode/hailuome/blob/main/docs/images/login.en.png">
    <img src="https://raw.githubusercontent.com/tsjworldcode/hailuome/main/docs/images/login.en.png" alt="Hailuome English owner login — personal social node" width="340" />
  </a>
</p>

## Home timeline after sign-in

<p align="center">
  <a href="https://github.com/tsjworldcode/hailuome/blob/main/docs/images/home.png">
    <img src="https://raw.githubusercontent.com/tsjworldcode/hailuome/main/docs/images/home.png" alt="Hailuome home timeline — decentralized social network feed" width="880" />
  </a>
</p>

<a id="compare"></a>

## Which setup fits you?

| What matters to you? | Social platform | Independent blog | Hailuome |
|---|---|---|---|
| Getting started | Create an account | Choose a host or run your own site | Deploy to your Cloudflare account with GitHub Actions |
| Managing posts | The platform hosts them. Export options vary. | Depends on your hosting setup | Posts stay in your own account; nobody else can delete them. You manage them and answer for them. Export when you move. |
| Following friends | Follow accounts on the platform | Often via RSS or email | Read posts from other Hailuome sites in your own timeline |
| Private conversations | Varies by platform | Usually a separate app | End-to-end encryption for DMs between mutual followers and for group chats |

For a quick signup, a hosted platform is simpler. Choose Hailuome if you want to run your own site and follow friends across nodes. Discovery relies on the Hailuome registry. Public posts can be copied by readers.

[Android source](https://github.com/tsjworldcode/hailuo-android) (Android 10+) · [Alternate website](https://ava1314.eu.org/en/)

## What you get

| Area | Capabilities |
|---|---|
| Core social | Create / edit / delete posts (text + images), follow / unfollow, timeline, likes, replies, bookmarks, drafts, offline support, PWA |
| Interface and language | Chinese / English UI switch, light / dark themes, mobile bottom navigation with a More sheet, image lightbox |
| Private messaging | 1:1 end-to-end encrypted DMs (mutual followers), end-to-end encrypted group chats (Gossip-tree relay), group membership and approval management, 1:1 voice calls (WebRTC, optional Cloudflare TURN) |
| Privacy and access control | Five read-protection modes (`public-read` / `token-required` / `following-only` / `mutual-only` / `owner-only`), blocklists, token revocation, TOTP 2FA |
| Data and security | Ed25519 post signatures, follower tokens with 24h TTL and revocation, Worker A never public, node export / import migration |
| Owner tools | Private notes (owner-only, optional E2EE), interest-based ranking with explanations, media storage routing (KV / R2 / B2 / Filebase) |
| Discovery and federation | Register via the Hailuo Registry, exact handle lookup, daily sync, official posts and global blocklist delivery; nodes read each other directly from Worker B |

> End-to-end encryption covers DM and group-chat message content; the server only forwards and stores ciphertext. This project has **not** completed an independent third-party security audit. See [Security and privacy](#security-and-privacy).

---

## Architecture and trust boundaries

```mermaid
flowchart LR
  Owner[Owner browser] --> Web[Web Worker Static Assets / Owner Gateway]
  Web -->|Service Binding + HMAC| A[Worker A private write layer]
  A --> D1[(D1 authoritative data)]
  A --> KV1[(KV cache / state)]
  A -->|signed requests| Registry[Hailuo Registry]

  Follower[Followers / other nodes] --> B[Worker B public read layer]
  B --> KV2[(posts / images / state KV)]
  OtherNode[Other nodes] --> B
```

- **Worker A is the private write layer**: it handles owner login, posting, follows, token issuance, and blocklists. Its address is never written to public docs, CORS, or the registry. Owner write requests go from the Web Worker Owner Gateway to Worker A over a Cloudflare Service Binding with HMAC v3.
- **Worker B is the only public entry point**: followers and other nodes read posts, images, and state through Worker B. Worker B does not bind D1.
- **The registry is an external dependency**: it provides node discovery, registration, handle lookup, official content, and related services, but does not keep an authoritative copy of node posts. Nodes read other nodes directly from their Worker B endpoints.
- **Not ActivityPub**: this is not an ActivityPub or AT Protocol implementation and does not interoperate with Mastodon, Bluesky, etc. out of the box.
- **Not "zero centralization"**: nodes connect through the Hailuo Registry and the node protocol. If the registry is unavailable, local data and direct reads between known nodes still work, but registration, lookup, and other registry-dependent features are affected.

---

<a id="deploy"></a>

## Quick start (GitHub Actions)

The first deployment must use **GitHub Actions**. It automatically creates D1 / KV resources and deploys Worker A, Worker B, the Web Worker (Static Assets + Owner Gateway), and a same-named Pages dual web entry (the same frontend is published to both `workers.dev` and `pages.dev`; users in mainland China should prefer `pages.dev`). Button-based one-click deploy templates do not create these resources and will fail on first run.

### Account resources checklist (read before deploying)

A single Hailuome node creates and keeps the following resources in your Cloudflare account:

| Resource | Node usage | Free account limit | Notes |
|---|---|---|---|
| D1 databases | **6** (`IDENTITY_DB` / `GOVERNANCE_DB` / `CONTENT_DB` / `DB_IMPORT` / `MESSAGING_DB` / `MESSAGING_SHARD_1`) | 10 / account | Uses **6/10**, leaving 4 database slots |
| KV namespaces | **3** (`POSTS_CACHE_KV` / `IMAGE_KV` / `STATE_KV`) | — | Post cache, images (default), and node state |
| R2 media bucket (optional) | **1** (`hailuo-node-media-{group}`) | ~10 GB/month storage | Deployment auto-probes: creates/reuses the bucket and binds `HAILUO_IMAGE_R2` when **Workers R2 Storage Edit** permission is available; skipped on failure/no permission and images continue using `IMAGE_KV` (`SKIP_R2=1` opts out) |
| Workers | **3** (Worker A private write layer + Worker B public read layer + Web Worker for Static Assets and Owner Gateway) | — | A `workers.dev` subdomain is registered automatically if the account has none; the Web Worker and Pages project share the same name as dual web entries |
| Pages | **1** (same name as the Web Worker; dual web entry at `pages.dev`) | — | Published together with the Web Worker on every deployment; mainland China users should prefer `pages.dev`, and cover thumbnails reuse the Worker proxy through the `WEB_WORKER` Service Binding |
| Cron triggers | **1** (Worker A: `* * * * *`) | 5 / account | Uses **1/5**, leaving 4 trigger slots |

> ⚠️ The following quotas are **shared at the account level**. Any other Worker / D1 / KV / R2 / Pages / Cron projects already in the account consume them together with this node:
> - **D1 databases: 10 / account** — the node uses 6, leaving **4**;
> - **Cron triggers: 5 / account** — the node uses 1, leaving **4**;
> - **Workers requests: 100,000 / day** (Worker A + Worker B + Web Worker combined);
> - **D1 rows written: 100,000 / day, rows read: 5,000,000 / day** (all D1 databases in the account combined);
> - **KV writes: 1,000 / day** (all KV namespaces in the account combined; the main constraint);
> - **R2 storage: ~10 GB/month** (optional; counted when the R2 media bucket is used; overage is billed).

**Use a Cloudflare account with no other projects** (a fresh empty account is ideal). If you reuse an existing account, first confirm: **at least 4 free D1 database slots, at least 4 free Cron trigger slots, and KV writes not consumed by other projects**. The official registry (`hailuo-registry`) must be deployed in a **separate** Cloudflare account, never the same account as this node.

### Prerequisites

- A **GitHub account** (fork this repository)
- A **Cloudflare account** (Free Tier is enough; **use a fresh account with no other projects, or confirm at least 4 free D1 slots, at least 4 free Cron slots, and KV writes not consumed by other projects**; keep it separate from the official registry account to avoid shared quotas and permission boundaries)
- A Cloudflare API Token with at least **Edit Cloudflare Workers**, **D1 Edit**, **Workers KV Storage Edit**, **Cloudflare Pages Edit**, and **Account Settings Read**. Add **Realtime Admin** if you want automatic TURN key creation, and optionally **Workers R2 Storage Edit** — when granted, deployment automatically creates and binds the `hailuo-node-media-*` media bucket; without it deployment still succeeds (bucket creation is skipped and images continue using KV).

### Five steps

1. **Fork this repository** to your GitHub account.

   > The two shortcuts below point to the upstream repository. After forking, replace `tsjworldcode/hailuome` in the URL with your own username and repository name.
   >
   > - [① Add the Cloudflare token to Secrets](https://github.com/tsjworldcode/hailuome/settings/secrets/actions/new)
   > - [② Run the workflow: Deploy hailuome to Cloudflare](https://github.com/tsjworldcode/hailuome/actions/workflows/deploy.yml)

2. In your fork, open **Settings → Secrets and variables → Actions** and add:

   | Secret | Required | Purpose |
   |---|---|---|
   | `CLOUDFLARE_API_TOKEN` | ✅ | Cloudflare API Token |
   | `OWNER_SEED_PASSWORD` | ✅ (first deploy / reset) | Owner password: at least 8 characters and must include both letters and digits. Written on first deploy when the owner table is empty; existing owners are not overwritten by normal redeploys. **Forgot password reset**: update this Secret to a new strong password, then tick `reset_owner_credentials` in Run workflow (read only from the Secret, never typed into a public input); if ticked while this Secret is missing, reset is skipped and normal deployment continues |
   | `OWNER_SEED_USERNAME` | Optional | Initial owner login name (defaults to `admin`; change username and password after first login); password resets keep the existing username by default |
   | `CLOUDFLARE_ACCOUNT_ID` | ✅ | Cloudflare Account ID (shown on the right side of the dashboard); configure it before deploying |
   | `WORKER_SECRETS_JSON` | Optional | Custom Worker secrets (JSON object); generated automatically on first deploy if omitted |
   | `REGISTRY_URL` | Optional | Override the default registry URL |
   | `TURN_KEY_ID` / `TURN_KEY_SECRET` | Optional | Reuse existing TURN credentials; first deploy can also create them automatically |
   | `GH_SECRETS_TOKEN` | Optional | Persists an auto-created TURN key back into repository Secrets |

3. Open **Actions → Deploy hailuome → Run workflow** in your fork and run the `main` branch. `reset_owner_credentials` is unchecked by default (redeploys never change existing credentials); only tick it after updating the `OWNER_SEED_PASSWORD` Secret to a new password when you forgot it (keeps the existing username, forces renaming only for the default `admin`; rotates the salt, so the old wrapped vault and DM identity must be rebuilt).
4. Wait about 10–20 minutes (first-time resource creation is slow). When it finishes, open the run's **Summary** to get the Worker B public URL, Web Worker URL, Pages dual-entry URL, and placeholder handle.
5. Open the Web Worker or Pages URL (prefer `pages.dev` in mainland China) and sign in with your `OWNER_SEED_USERNAME` / `OWNER_SEED_PASSWORD`. Change your username and password when prompted, then register with the registry in Settings.

> **The Worker A address is never shown in the Summary, logs, or public docs** (private write layer; owner writes go through the Web Worker Owner Gateway → Service Binding + HMAC v3).
>
> Re-running the workflow is idempotent: existing D1 / KV / Worker resources, owner credentials, and live secrets are not deleted or reset (only a run that explicitly ticks `reset_owner_credentials` resets the owner password). The Pages dual entry is published together with the Web Worker on every deployment.

Full deployment guide (currently in Chinese): **[docs/deploy-github-actions.md](./docs/deploy-github-actions.md)**. Local PowerShell deployment: **[docs/部署指南.md](./docs/部署指南.md)**. Technical reference: **[docs/deploy.md](./docs/deploy.md)**.

---

## Free tier and real costs

The following reflects Cloudflare's Free plan limits **checked in December 2026**. Always verify with the [Cloudflare pricing docs](https://developers.cloudflare.com/workers/platform/pricing/) and your account dashboard:

| Resource | Free plan limits (daily unless noted) |
|---|---|
| `Workers` | ~100,000 requests/day; limited CPU time |
| D1 | ~5,000,000 rows read/day, 100,000 rows written/day; ~5 GB total storage (account-level) |
| KV | ~100,000 reads/day, 1,000 writes/day; ~1 GB total storage (account-level) |
| Pages | Free static requests and bandwidth with limited builds; published together with the Web Worker as the dual web entry preferred in mainland China |
| R2 | Optional media object storage: ~10 GB/month storage; deployment auto-probes and creates the bucket (falls back to KV if skipped/failed); overage is billed |
| TURN | Optional voice call relay (Cloudflare Realtime TURN): relays audio only when 1:1 WebRTC voice calls cannot connect directly; auto-created when the deployment token includes **Realtime Admin**, otherwise skipped with STUN/host fallback; shares ~**1,000 GB/month** free egress with SFU, then ~**$0.05/GB** (checked Dec 2026; see [official pricing](https://developers.cloudflare.com/realtime/pricing/)) |

**What a deployed node actually uses** (other projects in the same account share the same free limits):

| Resource used after deployment | Amount | Free limit and remaining |
|---|---|---|
| D1 databases | **6** | 10 / account, 4 slots left |
| KV namespaces | **3** | — |
| R2 media bucket (optional) | **1** (auto-probed and created) | ~10 GB/month storage, overage may be billed; skipped when no permission/failure and images use KV |
| Workers | **3** (Worker A + Worker B + Web Worker) | — |
| Pages projects (dual web entry) | **1** (same name as the Web Worker; auto-created/reused) | — |
| Cron triggers | **1** (Worker A) | 5 / account, 4 slots left |

- The project is designed around the Free Tier: counters, rate limits, sessions, and other per-request writes use D1 instead of burning the 1,000/day KV write limit.
- A node uses **6 D1 databases** (6 of the free limit of 10), **3 KV namespaces**, **1 R2 media bucket (optional, auto-probed)**, **3 Workers** (A / B / Web), **1 Pages project** (dual web entry), and **1 Cron trigger** (1 of 5 slots). **Use a Cloudflare account with no other projects for deployment**.
- Do not read this as "free forever" or "unlimited": actual cost depends on node activity and optional features.

---

## Optional capabilities (enable as needed)

All of the following are **optional**: the node deploys and runs without them, and they do not depend on each other:

| Optional capability | Purpose | How it is enabled | Pricing |
|---|---|---|---|
| **R2 media object storage** | Stores large images, videos, and other media (small images stay in KV by default) | Deployment auto-probes: with **Workers R2 Storage Edit** permission it creates/reuses the `hailuo-node-media-{group}` bucket and binds `HAILUO_IMAGE_R2`; otherwise it skips and images continue using KV (`SKIP_R2=1` opts out) | ~10 GB/month storage free, overage billed |
| **TURN voice relay** | Relays audio via Cloudflare Realtime TURN only when 1:1 voice call peers cannot connect directly (unrelated to storage) | With **Realtime Admin** permission, deployment auto-creates/reuses a TURN key; otherwise skipped and calls fall back to STUN/host | Shares ~1,000 GB/month free egress with SFU, then ~$0.05/GB; see official pricing |
| **Backblaze B2 / Filebase** | Third-party S3-compatible object storage; optional media/private attachment backend | Not auto-created; the owner supplies account credentials and configures them (B2 five fields / Filebase config) | Billed by the respective provider, not part of Cloudflare free allowances |

> Queues / Durable Objects are internal extension options, disabled by default in normal deployments; no resources are created automatically.

---

## FAQ

**How is Hailuome different from Mastodon / GoToSocial?**  
Hailuome runs on Cloudflare Workers / D1 / KV with no VPS to maintain (the web frontend is served by both Web Worker Static Assets and a same-named Pages dual entry; prefer `pages.dev` in mainland China) and separates a private write layer from a public read layer. It is not an ActivityPub implementation and does not interoperate with Mastodon or Bluesky by default.

**What happens if the registry goes down?**  
Your node data remains in your Cloudflare account, and content pulls between already-followed nodes can continue directly against each other's Worker B. Registry-dependent features such as new node registration, handle lookup, official content, and recommendations are affected. Running your own registry is outside this repository.

**Why can't Worker A be public?**  
Worker A is the private write layer with owner write access and signing keys. Exposing its address expands the attack surface and breaks read/write isolation. Only Worker B is public; owner writes go through the Web Worker Owner Gateway, a Service Binding, and HMAC.

**Does deployment cost money?**  
Basic deployment targets Cloudflare's Free Tier, but you need your own GitHub and Cloudflare accounts and must stay within the free limits above. Optional R2 or TURN usage beyond free allowances may cost money.

**What is TURN, and why was it grouped with R2?**  
TURN is the WebRTC relay service from Cloudflare Realtime; it is used only for 1:1 voice calls when the two sides cannot connect directly. R2 is media object storage — they are unrelated. They were previously listed in the same row only because both are optional capabilities, and are now separate rows. Deployment auto-creates TURN when the token includes **Realtime Admin**; otherwise it is skipped and calls fall back to STUN/host without affecting deployment. Per Cloudflare Realtime's official pricing page (checked Dec 2026), TURN and SFU share ~1,000 GB/month of free egress, then ~$0.05/GB.

**Are DMs and group chats really end-to-end encrypted?**  
Message content is encrypted in the browser and the server only forwards and stores ciphertext. The project has not yet been independently audited; do not advertise it as "absolutely secure".

**Can I migrate or export my node data?**  
Yes. Node export / import migration is supported, including a staged cutover flow. See the migration and deployment docs under `docs/`.

**I forgot the password after the first deployment.**  
The first deployment requires a strong `OWNER_SEED_PASSWORD`; otherwise the seed step aborts with an error. If you forget the password later: update the `OWNER_SEED_PASSWORD` Secret to a new strong password, then open **Actions → Deploy hailuome → Run workflow** and tick `reset_owner_credentials` (unchecked by default, applies to that run only; keeps the existing username and forces renaming only for the default `admin`; rotates the salt, so the old wrapped vault must be rebuilt and the DM identity regenerated). If `reset_owner_credentials` is ticked but `OWNER_SEED_PASSWORD` is not configured, the run skips the password reset and continues as a normal deployment; existing credentials stay unchanged and the workflow does not fail. For local deployment use `.\scripts\deploy-all.ps1 -ResetOwnerCredentials` or `.\scripts\reset-owner-login.ps1`.

---

## Security and privacy

- Worker A is never public; followers and external nodes read only from Worker B.
- Follower access uses Ed25519 follower tokens (24h TTL) with blocklist revocation; posts carry Ed25519 signatures for verification.
- DM and group-chat content is end-to-end encrypted; the server only forwards and stores ciphertext.
- Logs and examples never contain real IP addresses, email addresses, tokens, node handles, or Worker A addresses.
- This project has not completed an independent third-party security audit; do not treat design goals as audit results.
- For security issues, read [SECURITY.md](./SECURITY.md) and report privately through GitHub Security. Do not open a public issue.

---

## Local development and checks

```bash
npm ci
npm run typecheck
npm run dev:worker-a     # default port 8787
npm run dev:worker-b     # default port 8788
npm run dev:web          # default port 4321
```

Apply local D1 migrations to the relevant binding:

```bash
npm exec -- wrangler d1 migrations apply IDENTITY_DB --local --config apps/worker-a/wrangler.toml
```

The public repository ships four read-only deployment contract checks that never call Cloudflare:

```bash
npm run test:deploy-github-actions
npm run test:ed25519-key-consistency
npm run test:deploy-config-consistency
npm run audit:deploy-shell-hazards
```

Repository layout:

```text
apps/worker-a/     # Private write layer: posts, follows, tokens, blocklists, Cron
apps/worker-b/     # Public read layer: posts, images, follower tokens, federation reads
web/               # Astro + Preact frontend; functions/ is the owner write gateway
packages/          # Shared libraries: crypto / types / utils / otel / registry-protocol
scripts/           # Deployment and gate scripts
docs/              # Deployment, API contracts, troubleshooting
```

---

## Contributing

- Read [CONTRIBUTING.md](./CONTRIBUTING.md) before submitting.
- First-time PRs must confirm the [Contributor License Agreement (CLA)](./.github/CLA.md).
- Cloudflare developers and self-hosting enthusiasts are welcome to try it, report deployment issues, and contribute improvements.

## License

This project is licensed under **AGPL-3.0-only**. See [LICENSE](./LICENSE) and [NOTICE](./NOTICE).

- Self-hosting, modification, and commercial use are allowed under the AGPL.
- If you run a modified version as a network service, you must offer the corresponding source to its users (AGPL §13).
- Closed-source commercial use or closed-source hosted services require a separate [commercial license](./COMMERCIAL_LICENSE.md).
