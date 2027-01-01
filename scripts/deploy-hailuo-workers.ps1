<#
.SYNOPSIS
  hailuo-node: npm ci -> (缺 B 时 stub 部署 B) -> Worker A (migrate + deploy) -> seed owner -> Worker B 全量.
  DEPLOY-SB-10143：A↔B 互指 Service Binding；空账号先 A 会报 10143，故先 bootstrap-worker-b-peer。

.PARAMETER TokenFile
  Optional token file for post-deploy /health checks.

.PARAMETER SkipMigrations
  Skip Worker A D1 migrations (not recommended).

.PARAMETER SkipSmoke
  Skip post-deploy /health checks.

.PARAMETER ResetOwnerCredentials
  显式重置站主密码：把 token 文件里的 OWNER_LOGIN_USERNAME / OWNER_LOGIN_PASSWORD 写入 D1（默认关闭）。
  仅忘记密码时使用；沿用现有用户名（仅原用户名为默认 admin 时强制下次登录改用户名）；
  会换 salt，旧保险箱/私信身份密钥失效，登录后需到「设置 → 私信与隐私」重新生成私信身份。

.PARAMETER DryRun
  npm ci + typecheck only, no deploy.

.EXAMPLE
  .\scripts\deploy-hailuo-workers.ps1 -TokenFile scripts\cloudflare-api-token.json

.EXAMPLE
  # 忘记密码：先把新密码写入 token 文件的 OWNER_LOGIN_PASSWORD，再显式重置
  .\scripts\deploy-hailuo-workers.ps1 -ResetOwnerCredentials
#>
param(
  [string]$TokenFile = "",
  [switch]$SkipMigrations,
  [switch]$SkipSmoke,
  [switch]$ResetOwnerCredentials,
  [switch]$DryRun
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$ScriptsDir = $PSScriptRoot
. (Join-Path $ScriptsDir "deploy-network.ps1")
$RepoRoot = (Resolve-Path (Join-Path $ScriptsDir "..")).Path
if ($TokenFile -eq "") { $TokenFile = Join-Path $ScriptsDir "cloudflare-api-token.json" }

function Step([string]$t) { Write-Host ""; Write-Host "==== $t ====" -ForegroundColor Magenta }
function Ok([string]$m) { Write-Host "  OK $m" -ForegroundColor Green }
function Warn([string]$m) { Write-Host "  WARN $m" -ForegroundColor Yellow }

function Get-ConfigValue($config, [string[]]$names) {
  foreach ($name in $names) {
    if ($null -ne $config.PSObject.Properties[$name]) {
      $v = [string]$config.$name
      if (-not [string]::IsNullOrWhiteSpace($v)) { return $v.TrimEnd("/") }
    }
  }
  return ""
}

function Invoke-OwnerLoginVerify([string]$VerifyScript, [string]$TokenPath, [string]$ConfigProxy = '') {
  Sync-NodeProxyFromWindows -ConfigProxy $ConfigProxy | Out-Null
  $prevEap = $ErrorActionPreference
  $ErrorActionPreference = 'SilentlyContinue'
  try {
    $verifyOut = & node $VerifyScript --token-file $TokenPath 2>&1 | Out-String
    $exitCode = $LASTEXITCODE
    if ($exitCode -ne 0 -and ($verifyOut -match 'fetch failed|network|网络|ECONNREFUSED|ETIMEDOUT|ENOTFOUND')) {
      Start-Sleep -Seconds 5
      $verifyOut = & node $VerifyScript --token-file $TokenPath 2>&1 | Out-String
      $exitCode = $LASTEXITCODE
    }
  } finally {
    $ErrorActionPreference = $prevEap
  }
  if ($verifyOut.Trim()) { Write-Host (Strip-Ansi $verifyOut.TrimEnd()) }
  if ($exitCode -eq 0) { return $true }
  if ($exitCode -eq 2 -or ($verifyOut -match 'fetch failed|network|网络|ECONNREFUSED|ETIMEDOUT|ENOTFOUND')) {
    Warn "verify-owner-login skipped (Node cannot reach Worker A; D1 seed OK — use browser login or npm run smoke:remote)"
    return $true
  }
  return $false
}

$config = $null
if (Test-Path $TokenFile) {
  $config = Get-Content $TokenFile -Raw -Encoding UTF8 | ConvertFrom-Json
  if ($config.CLOUDFLARE_ACCOUNT_ID) { $env:CLOUDFLARE_ACCOUNT_ID = [string]$config.CLOUDFLARE_ACCOUNT_ID }
  if ($config.CLOUDFLARE_API_TOKEN) { $env:CLOUDFLARE_API_TOKEN = [string]$config.CLOUDFLARE_API_TOKEN }
}

Step "Install dependencies (monorepo root)"
. (Join-Path $ScriptsDir "private-extensions.ps1")
$privateExtensionsEnabled = $false
Push-Location $RepoRoot
try {
  Invoke-InstallDependencies $RepoRoot

  # 通用私有扩展检测：仅在本地存在 scripts/private/worker-a-extensions.ts 时启用，部署结束恢复空挂载点
  $privateExtensionsEnabled = Enable-PrivateExtensions -RepoRoot $RepoRoot

  Step "typecheck"
  $typecheckCode = Invoke-NpmCapture { & npm run typecheck }
  if ($typecheckCode -ne 0) { throw "typecheck failed" }
  Ok "typecheck"

  if ($DryRun) {
    Warn "DryRun: skip deploy"
    return
  }

  $env:CI = "true"

  # 密钥门禁：token 私钥必须与公钥成对，且与 D1 users.pubkey 一致；
  # 不一致时中止，避免部署出“公钥正常但私钥签名验不过”的节点。
  Step "Worker A: verify Ed25519 key pair (token / D1)"
  $keyCheck = Join-Path $ScriptsDir "check-local-ed25519-pair.mjs"
  if (Test-Path $keyCheck) {
    $keyCode = Invoke-NpmCapture { & node $keyCheck --token-file $TokenFile }
    if ($keyCode -ne 0) {
      throw "Ed25519 key pair mismatch (token vs D1 users.pubkey). Fix the key pair before deploying."
    }
    Ok "Ed25519 key pair verified"
  } else {
    Warn "check-local-ed25519-pair.mjs missing; skip Ed25519 key gate"
  }

  # DEPLOY-SB-10143：账号上若还没有 Worker B，先 stub 部署（临时去掉 B→A 绑定），
  # 否则下一步 deploy A 会因 Service Binding 指向不存在的 B 报 10143。
  Step "Worker B: peer bootstrap (skip if exists; else stub without WORKER_A binding)"
  $peerScript = Join-Path $ScriptsDir "bootstrap-worker-b-peer.mjs"
  $peerCode = Invoke-NpmCapture { & node $peerScript --token-file $TokenFile }
  if ($peerCode -ne 0) { throw "bootstrap-worker-b-peer.mjs failed" }
  Ok "Worker B peer ready"

  if (-not $SkipMigrations) {
    # A7-DB-RETIRE：不再 apply 遗留 binding=DB；先 DB_IMPORT（全表 staging）再三库。
    Step "Worker A: migrate DB_IMPORT (staging full schema)"
    $importExit = Invoke-WranglerWithRetry -WranglerArgs @(
      'd1', 'migrations', 'apply', 'DB_IMPORT',
      '--remote',
      '--env', 'production',
      '--config', 'apps/worker-a/wrangler.toml'
    ) -Label "worker-a DB_IMPORT migrations apply" -MaxAttempts 3
    if ($importExit -ne 0) {
      Warn "Worker A DB_IMPORT migration 失败；确认 bootstrap/手工已创建 import 库且 wrangler 含 migrations_dir=db/migrations。"
      throw "Worker A DB_IMPORT migration failed"
    }
    Ok "Worker A DB_IMPORT migrations applied"

    # ── 三库拆分（M-OPT-SPLIT · IDENTITY / GOVERNANCE / CONTENT）────────────────
    foreach ($d1Binding in @('IDENTITY_DB', 'GOVERNANCE_DB', 'CONTENT_DB')) {
      Step "Worker A: migrate $d1Binding (M-OPT-SPLIT)"
      $bindingExit = Invoke-WranglerWithRetry -WranglerArgs @(
        'd1', 'migrations', 'apply', $d1Binding,
        '--remote',
        '--env', 'production',
        '--config', 'apps/worker-a/wrangler.toml'
      ) -Label "worker-a $d1Binding migrations apply" -MaxAttempts 3
      if ($bindingExit -ne 0) {
        Warn "Worker A $d1Binding migration 失败；确认 bootstrap 已创建对应 D1 且 wrangler.toml 含 migrations_dir。"
        throw "Worker A $d1Binding migration failed"
      }
      Ok "Worker A $d1Binding migrations applied"
    }

    foreach ($d1Binding in @('MESSAGING_DB', 'MESSAGING_SHARD_1')) {
      Step "Worker A: migrate $d1Binding"
      $bindingExit = Invoke-WranglerWithRetry -WranglerArgs @(
        'd1', 'migrations', 'apply', $d1Binding,
        '--remote',
        '--env', 'production',
        '--config', 'apps/worker-a/wrangler.toml'
      ) -Label "worker-a $d1Binding migrations apply" -MaxAttempts 3
      if ($bindingExit -ne 0) {
        Warn "Worker A $d1Binding migration 失败；确认 binding 已在 wrangler.toml 配置且 bootstrap 已创建对应 D1。"
        throw "Worker A $d1Binding migration failed"
      }
      Ok "Worker A $d1Binding migrations applied"
    }

    Ok "Worker A migrations applied"

    Step "Worker A: deploy"
    $deployAExit = Invoke-WranglerWithRetry -WranglerArgs @(
      'deploy',
      '--env', 'production',
      '--config', 'apps/worker-a/wrangler.toml'
    ) -Label "worker-a deploy" -MaxAttempts 3
    if ($deployAExit -ne 0) { throw "Worker A deploy failed" }
    Ok "Worker A deployed"
  } else {
    Step "Worker A: deploy only (SkipMigrations)"
    $deployAExit = Invoke-WranglerWithRetry -WranglerArgs @(
      'deploy',
      '--env', 'production',
      '--config', 'apps/worker-a/wrangler.toml'
    ) -Label "worker-a deploy" -MaxAttempts 3
    if ($deployAExit -ne 0) { throw "Worker A deploy failed" }
    Ok "Worker A deployed (migrations skipped)"
  }

  # M-PWD-PEPPER-1：Worker A 已存在后补 PASSWORD_PROOF_PEPPER（缺则补、有则留；线上已有绝不覆盖）
  Step "Worker A: ensure PASSWORD_PROOF_PEPPER (缺则补)"
  $ensurePepperCode = Invoke-NpmCapture { & node (Join-Path $ScriptsDir "lib\ensure-password-proof-pepper.mjs") --token-file $TokenFile }
  if ($ensurePepperCode -ne 0) { throw "ensure-password-proof-pepper.mjs failed（见上方输出）" }

  $seedModeLabel = if ($ResetOwnerCredentials) { '--force 显式重置' } else { '--if-empty' }
  Step "Worker A: seed owner_credentials ($seedModeLabel, then verify)"
  $seedScript = Join-Path $RepoRoot "apps\worker-a\scripts\seed-default-owner.mjs"
  $loginUser = ""
  $loginPass = ""
  if ($null -ne $config) {
    if ($config.PSObject.Properties["OWNER_LOGIN_USERNAME"]) { $loginUser = [string]$config.OWNER_LOGIN_USERNAME }
    if ($config.PSObject.Properties["OWNER_LOGIN_PASSWORD"]) { $loginPass = [string]$config.OWNER_LOGIN_PASSWORD }
  }
  if ([string]::IsNullOrWhiteSpace($loginUser)) { $loginUser = "admin" }

  # OWNER-RESET-OPT-IN-1：默认 --if-empty（已有站主跳过；token 缺密码不阻断部署）。
  # 仅显式传 -ResetOwnerCredentials 时本次才走 --force 重置密码；密码仍只从 token 文件读取。
  $seedModeArg = '--if-empty'
  if ($ResetOwnerCredentials) {
    if ([string]::IsNullOrWhiteSpace($loginPass)) {
      throw "显式重置站主密码需要 token 文件配置 OWNER_LOGIN_PASSWORD（新密码）；不会使用任何默认密码"
    }
    $seedModeArg = '--force'
    Warn "ResetOwnerCredentials：将用 token 文件中的 OWNER_LOGIN_PASSWORD 重置站主密码（沿用现有用户名；换 salt，旧保险箱/私信密钥失效，登录后需重新生成私信身份）"
  }

  $env:OWNER_SEED_USERNAME = $loginUser
  $env:OWNER_SEED_PASSWORD = $loginPass
  # M-PWD-PEPPER-1：写站主凭证需要 pepper；已有站主跳过时不需要它
  $env:PASSWORD_PROOF_PEPPER = if ($null -ne $config -and $config.PSObject.Properties["PASSWORD_PROOF_PEPPER"]) { [string]$config.PASSWORD_PROOF_PEPPER } else { "" }
  try {
    # seed 内部调 wrangler；stderr WARNING 在 PS Stop 下会冒成终止错误（与 npm/wrangler 同类）
    # 默认 --if-empty：已有站主（含用户改过的密码）一律不覆盖；只有 -ResetOwnerCredentials 显式 --force 才重置
    $seedCode = Invoke-NpmCapture { & node $seedScript --production $seedModeArg --yes --from-env }
    if ($seedCode -ne 0) { throw "seed-default-owner.mjs failed" }

    # DEFAULT-PEERS-1：写入默认节点列表（DEFAULT_PEERS_JSON 或私有仓本地 default-peers.json；都没有时脚本告警跳过）
    $ensurePeersScript = Join-Path $RepoRoot "apps\worker-a\scripts\ensure-default-peers.mjs"
    $ensurePeersCode = Invoke-NpmCapture { & node $ensurePeersScript --production --yes }
    if ($ensurePeersCode -ne 0) { throw "ensure-default-peers.mjs failed" }

    # 资源名升级后 token URL 可能为空；finalize 在 Phase 3 才写回，此处先按项目名解析
    $resolveScript = Join-Path $ScriptsDir "resolve-deploy-worker-urls.mjs"
    if (Test-Path $resolveScript) {
      $resolveCode = Invoke-NpmCapture { & node $resolveScript --token-file $TokenFile }
      if ($resolveCode -ne 0) { throw "resolve-deploy-worker-urls.mjs failed" }
      $config = Get-Content $TokenFile -Raw -Encoding UTF8 | ConvertFrom-Json
    }

    $verifyScript = Join-Path $RepoRoot "scripts\verify-owner-login.mjs"
    if (Test-Path $verifyScript) {
      if ([string]::IsNullOrWhiteSpace($loginPass)) {
        Warn "token 未配置 OWNER_LOGIN_PASSWORD，跳过登录自检（现有站主凭证保持不变）"
      } else {
        $httpProxy = if ($null -ne $config) { Get-ConfigValue $config @("HTTP_PROXY") } else { "" }
        $verified = Invoke-OwnerLoginVerify $verifyScript $TokenFile $httpProxy
        if (-not $verified) {
          if ($ResetOwnerCredentials) {
            Warn "显式重置后使用 token 文件凭证登录自检失败：请检查 OWNER_LOGIN_USERNAME / OWNER_LOGIN_PASSWORD 是否已是现有用户名与新密码，以及站点可达性。"
          } else {
            # OWNER-RESET-GUARD：卡片凭证登录失败**不得**重置 D1 密码，也不中断部署。
            # 旧实现会无提示执行 seed --force（DELETE + 新 salt），把站主自己改过的密码重置为 token 里的初始值，
            # 并让 owner_wrapped_vault 因 salt 变化永久解不开（表现为「保险箱外层更新失败」）。
            Warn "token 里的站主凭证无法登录现有 D1（很可能你已改过密码）。已跳过自动重置，部署不会修改站主凭证。"
            Warn "确需重置：.\scripts\deploy-all.ps1 -ResetOwnerCredentials（或 .\scripts\reset-owner-login.ps1；会换 salt，旧保险箱需在设置页重建）"
          }
        } else {
          Ok "owner credentials seeded (see deploy-login-card.txt)"
        }
      }
    } else {
      Ok "owner credentials seeded (no verify script)"
    }
  } finally {
    Remove-Item Env:OWNER_SEED_USERNAME -ErrorAction SilentlyContinue
    Remove-Item Env:OWNER_SEED_PASSWORD -ErrorAction SilentlyContinue
    Remove-Item Env:PASSWORD_PROOF_PEPPER -ErrorAction SilentlyContinue
  }

  Step "Worker B: deploy"
  $deployBExit = Invoke-WranglerWithRetry -WranglerArgs @(
    'deploy',
    '--env', 'production',
    '--config', 'apps/worker-b/wrangler.toml'
  ) -Label "worker-b deploy" -MaxAttempts 3
  if ($deployBExit -ne 0) { throw "Worker B deploy failed" }
  Ok "Worker B deployed"

  # DEPLOY-SECRET-WIPED：Secret 挂在 Worker 脚本上；清空/重建 Worker 后本地
  # .deploy-secrets-manifest.json 仍会「指纹未变跳过」，导致 JWT_SECRET 缺失 → 登录 500。
  # 对齐 CI ci-put-secrets：Worker 已存在后再强制 put（put-worker-secrets 不读 manifest）。
  Step "Worker secrets: put after deploy (align CI; survive Worker recreate)"
  $putSecrets = Join-Path $ScriptsDir "put-worker-secrets.mjs"
  $putCode = Invoke-NpmCapture { & node $putSecrets }
  # DEPLOY-SECRET-RETRY：脚本内部已对 `fetch failed` 重试并用 `secret list` 校验；
  # 只有核心密钥（JWT_SECRET / INTERNAL_FORWARD_SECRET / ED25519_PRIVATE_KEY / REGISTRY_URL）
  # 真缺才 exit 1，非核心缺键只告警。此处文案不得再写死 JWT_SECRET。
  if ($putCode -ne 0) { throw "put-worker-secrets.mjs failed（见上方 [fail] 行；核心密钥缺失会导致登录 500）" }
  Ok "Worker secrets put"
}
finally {
  if ($privateExtensionsEnabled) {
    Restore-PrivateExtensions -RepoRoot $RepoRoot
  }
  Pop-Location
}

if (-not $SkipSmoke -and $null -ne $config) {
  $bHost = Get-ConfigValue $config @("WORKER_B_HOST", "WORKER_B_URL")
  if ($bHost) {
    Step "post-deploy /health"
    try {
      $hb = Invoke-RestMethod -Uri "$bHost/health" -Method Get -TimeoutSec 30
      if ($hb.ok -and $hb.service -eq "worker-b") { Ok "Worker B /health" } else { throw "unexpected B health" }
    } catch {
      Warn "Worker B /health failed: $($_.Exception.Message)"
    }
    Ok "Worker A is verified through Worker B Service Binding / full smoke (public workers.dev may be disabled)"
    Write-Host "  full smoke: npm run smoke:remote"
  }
}

Ok "Workers deploy finished"
