/** @jsxImportSource preact */
/**
 * 整站登录门禁（类 X.com）：未登录站主时只展示登录页，不渲染 Feed / 导航 / 侧栏。
 *
 * - 视觉：Cloudflare 风格橙主色（#f6821f）+ 渐变背景 + 圆角卡片（M7-26g）
 * - 节点 API 入口由部署时 PUBLIC_WORKER_B_URL 注入，登录页不再展示或填写
 * - 再次访问：若 sessionStorage 仍有有效 JWT → 直接进入；否则仅用户名 + 密码
 */
import type { VNode } from 'preact';
import type { ComponentChildren } from 'preact';
import { effect, signal } from '@preact/signals';
import { useEffect } from 'preact/hooks';
import { getOwnerJwt, getLastLoginUsername, resolveWorkerAUrl } from '../lib/auth';
import { appBridge } from '../lib/appBridge';
import { ApiError, getErrorMessage } from '../lib/errors';
import {
  loginOwner,
  tryRestoreOwnerSession,
  type OwnerSession,
} from '../lib/ownerSession';
import { initLanguage, t } from '../lib/i18n';
import { LoginScreen } from './LoginScreen';
import { LoginDeployStatus } from './LoginDeployStatus';
import { startOwnerUnreadPolling } from '../lib/ownerUnreadStore';

interface Props {
  readonly children: ComponentChildren;
}

type GatePhase = 'checking' | 'login' | 'authed' | 'misconfigured';
type LoginStep = 'credentials' | 'totp';

function initialGatePhase(): GatePhase {
  if (typeof window === 'undefined') return 'authed';
  // 客户端首帧必须和 SSR 的 slot 内容对齐，避免 hydration mismatch；随后由 bootstrapSession 复验登录态。
  return 'authed';
}

const phase = signal<GatePhase>(initialGatePhase());
/** 首次 bootstrap 开始前不把 SSR 初始 authed 暴露给原生 App（避免登录加载页提前揭开）。 */
const authProbeReady = signal<boolean>(false);
/** bootstrap 异步复验期间统一对外报告 checking，避免 SSR 初始 authed 误导原生加载页。 */
const authBootstrapping = signal<boolean>(false);
const loginPending = signal<boolean>(false);
const passwordVisible = signal<boolean>(false);
export const errorMsg = signal<string | null>(null);
const usernameInput = signal<string>('');
const passwordInput = signal<string>('');
export const loginStep = signal<LoginStep>('credentials');
export const totpInput = signal<string>('');
export const recoveryInput = signal<string>('');
export const useRecoveryCode = signal<boolean>(false);
const sessionInfo = signal<OwnerSession | null>(null);
/** App 登录页「保持登录 24 小时」开关（仅当新版原生桥接声明 rememberLoginChoice 时展示） */
const rememberLoginChoiceSupported = signal<boolean>(false);
const rememberLoginPref = signal<boolean>(true);
export {
  loginPending,
  passwordInput,
  passwordVisible,
  usernameInput,
  rememberLoginChoiceSupported,
  rememberLoginPref,
};

// 暴露给 Android 原生加载页的状态标记（不包含任何凭据）：自动登录进行中保持品牌加载页，
// 仅真正进入主页或需要用户处理 TOTP/错误时才揭示网页登录界面。
if (typeof document !== 'undefined') {
  effect(() => {
    if (!authProbeReady.value) return;
    const root = document.documentElement;
    root.dataset.hailuoAuthPhase = authBootstrapping.value ? 'checking' : phase.value;
    root.dataset.hailuoLoginPending = loginPending.value ? '1' : '0';
    root.dataset.hailuoLoginStep = loginStep.value;
    root.dataset.hailuoLoginError = errorMsg.value ? '1' : '0';
  });
}
let bootstrapRunId = 0;
/** App 首屏自动填充只尝试一次，避免登录页重渲染时重复提交（凭证错误会消耗节点失败频控次数）。 */
let appAutoFillAttempted = false;

function setStaticShellVisible(visible: boolean): void {
  if (typeof document === 'undefined') return;
  const islands = document.querySelectorAll('astro-island[component-export="SiteAuthGate"]');
  for (const island of islands) {
    const slots = island.querySelectorAll(':scope > astro-slot, :scope > astro-static-slot');
    for (const slot of slots) {
      // Astro View Transitions 可能短暂保留新旧两个 island；两个都同步处理，避免旧静态壳残留。
      (slot as HTMLElement).hidden = !visible;
    }
  }
}

async function bootstrapSession(options: { readonly silent?: boolean } = {}): Promise<void> {
  const runId = ++bootstrapRunId;
  const hasJwt = Boolean(getOwnerJwt());
  const silent = options.silent === true || (hasJwt && phase.value === 'authed');
  if (!silent && !hasJwt) {
    phase.value = 'checking';
  }
  authBootstrapping.value = true;
  authProbeReady.value = true;
  errorMsg.value = null;

  try {
    const url = await resolveWorkerAUrl();
    if (!url) {
      if (runId === bootstrapRunId) phase.value = 'misconfigured';
      return;
    }

    const restored = await tryRestoreOwnerSession();
    if (runId !== bootstrapRunId) return;
    if (restored) {
      sessionInfo.value = restored;
      phase.value = 'authed';
      startOwnerUnreadPolling();
      // 已有有效会话：丢弃 App 首屏带入的登录凭据，避免多余登录请求
      void appBridge.discardInitialLogin();
      return;
    }
    sessionInfo.value = null;
    phase.value = 'login';
    // 预填最近一次登录 / 改名后的新用户名（改名后若仍用旧用户名会一直 AUTH_INVALID）
    if (!usernameInput.value) {
      const remembered = getLastLoginUsername();
      if (remembered) usernameInput.value = remembered;
    }
    // W1：App 内自动领取首屏填入的用户名/密码并提交（普通浏览器 / 旧节点为空操作）
    void tryAppAutoFillLogin();
  } finally {
    if (runId === bootstrapRunId) authBootstrapping.value = false;
  }
}

/** W1：仅在 App 桥接可用时执行一次；凭据由原生一次性交付，不落盘、不写日志。 */
async function tryAppAutoFillLogin(): Promise<void> {
  if (appAutoFillAttempted) return;
  appAutoFillAttempted = true;
  const creds = await appBridge.consumeInitialLogin();
  if (!creds || phase.value !== 'login') return;
  usernameInput.value = creds.username;
  passwordInput.value = creds.password;
  await performSubmit();
}

async function handleSubmit(e: Event): Promise<void> {
  e.preventDefault();
  await performSubmit();
}

async function performSubmit(): Promise<void> {
  errorMsg.value = null;

  if (!await resolveWorkerAUrl()) {
    errorMsg.value = t('loginEndpointMissingSubmit');
    return;
  }

  loginPending.value = true;
  try {
    const session = await loginOwner({
      username: usernameInput.value,
      password: passwordInput.value,
      ...(loginStep.value === 'totp' && !useRecoveryCode.value
        ? { totpCode: totpInput.value.trim() }
        : {}),
      ...(loginStep.value === 'totp' && useRecoveryCode.value
        ? { recoveryCode: recoveryInput.value.trim() }
        : {}),
      ...(rememberLoginChoiceSupported.value
        ? { rememberLogin: rememberLoginPref.value }
        : {}),
    });
    passwordInput.value = '';
    totpInput.value = '';
    recoveryInput.value = '';
    loginStep.value = 'credentials';
    useRecoveryCode.value = false;
    sessionInfo.value = session;
    phase.value = 'authed';
    startOwnerUnreadPolling();
    if (session.mustChangeCredentials && typeof window !== 'undefined') {
      window.location.href = '/settings';
    }
  } catch (err) {
    if (err instanceof ApiError && err.code === 'TOTP_REQUIRED') {
      loginStep.value = 'totp';
      errorMsg.value = null;
    } else if (err instanceof ApiError && err.code === 'AUTH_INVALID') {
      errorMsg.value = t('loginInvalid');
    } else if (err instanceof ApiError && err.status === 0) {
      // 仅网络层失败才提示「重新部署 / PUBLIC_WORKER_B_URL」
      errorMsg.value = t('loginEndpointUnavailable');
    } else if (
      err instanceof ApiError &&
      err.code === 'INTERNAL_ERROR' &&
      typeof err.body?.message === 'string' &&
      err.body.message.trim().length > 0
    ) {
      // 缺 JWT_SECRET 等运维类 500：展示服务端原文，勿被 catalog「服务暂时不可用」盖住
      errorMsg.value = err.body.message.trim();
    } else {
      errorMsg.value =
        err instanceof ApiError ? err.displayMessage : getErrorMessage({}, t('loginFailed'));
    }
  } finally {
    loginPending.value = false;
  }
}

function MisconfiguredScreen(): VNode {
  return (
    <div class="relative flex min-h-[100dvh] items-center justify-center bg-gradient-to-b from-zinc-100 via-zinc-50 to-orange-50/40 px-4 py-10 font-apple antialiased dark:from-zinc-950 dark:via-zinc-950 dark:to-zinc-900">
      <div class="w-full max-w-md rounded-2xl border border-rose-200/90 bg-white/95 p-8 text-center shadow-[0_8px_30px_rgba(15,23,42,0.08)] dark:border-rose-900/50 dark:bg-zinc-900/95">
        <h1 class="text-lg font-semibold text-rose-900 dark:text-rose-200">{t('loginMisconfiguredTitle')}</h1>
        <p class="mt-3 text-sm leading-relaxed text-slate-600 dark:text-zinc-300">
          {t('loginMisconfiguredBody')}
        </p>
        <p class="mt-2 text-xs text-slate-500 dark:text-zinc-400">
          {t('loginMisconfiguredHint')}
        </p>
        <LoginDeployStatus />
      </div>
    </div>
  );
}

function CheckingScreen(): VNode {
  return (
    <div
      data-i18n="loginChecking"
      class="flex min-h-[100dvh] items-center justify-center bg-zinc-100 text-sm text-zinc-600 dark:bg-zinc-950 dark:text-zinc-400"
    >
      {t('loginChecking')}
    </div>
  );
}

export function SiteAuthGate({ children }: Props): VNode {
  const hasJwt = Boolean(getOwnerJwt());
  const shellVisible = phase.value === 'authed' || hasJwt;
  // 在渲染阶段也同步一次静态 slot 可见性，避免 hydration/切页事件间隙露出旧的 SSR 内容。
  setStaticShellVisible(shellVisible);

  useEffect(() => {
    setStaticShellVisible(shellVisible);
  }, [phase.value]);

  useEffect(() => {
    initLanguage();
    // App 登录页保持登录开关：只有新版原生支持 rememberLoginChoice 时才展示并读取上次偏好。
    void appBridge.getCapabilities().then((caps) => {
      if (!caps || !caps.features.includes('rememberLoginChoice')) return;
      rememberLoginChoiceSupported.value = true;
      rememberLoginPref.value = caps.rememberLogin;
    });
    void bootstrapSession({ silent: shellVisible });

    const handlePageLoad = (): void => {
      void bootstrapSession({ silent: true });
    };
    document.addEventListener('astro:page-load', handlePageLoad);
    document.addEventListener('astro:after-swap', handlePageLoad);
    return () => {
      document.removeEventListener('astro:page-load', handlePageLoad);
      document.removeEventListener('astro:after-swap', handlePageLoad);
    };
  }, []);

  // 登出后 replace('/') 已是全新页：客户端无 ?_logout 标记，直接走 bootstrapSession。
  if (phase.value === 'checking' && hasJwt) {
    return <>{children}</>;
  }

  if (phase.value === 'checking') return <CheckingScreen />;
  if (phase.value === 'misconfigured') return <MisconfiguredScreen />;
  if (phase.value === 'login') return <LoginScreen onSubmit={handleSubmit} />;
  return <>{children}</>;
}
