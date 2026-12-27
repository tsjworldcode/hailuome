/**
 * Android App 原生桥接（W1 自动填充登录 / W2 保持登录）。
 *
 * - 只在海螺安卓 App 的 WebView 内可用：原生通过 WebViewCompat.addWebMessageListener 注入
 *   `window.hailuoAndroidBridge`（仅当前节点 origin、主 frame）；普通浏览器与旧节点无此对象，
 *   所有方法都安全返回 null/false，网页行为保持不变。
 * - 请求/应答按 id 关联，带超时；任何失败都静默降级，不阻塞登录。
 * - 不记录任何日志：请求参数可能包含登录凭据与 JWT。
 */

const BRIDGE_OBJECT_NAME = 'hailuoAndroidBridge';
const REQUEST_TIMEOUT_MS = 2000;
/** W3：App 内导出/备份/附件保存分块（原生端单文件上限 50MB）。 */
const FILE_CHUNK_BYTES = 128 * 1024;
const MAX_FILE_BYTES = 50 * 1024 * 1024;

interface InjectedWebBridge {
  postMessage(message: string): void;
  onmessage: ((event: { data?: unknown }) => void) | null;
}

interface BridgeRequest {
  readonly id: string;
  readonly type: string;
  readonly payload?: Record<string, unknown>;
}

interface BridgeResponse {
  readonly id?: unknown;
  readonly ok?: unknown;
  readonly data?: unknown;
  readonly error?: unknown;
}

export interface AppLoginCredentials {
  readonly username: string;
  readonly password: string;
}

export interface AppBridgeCapabilities {
  readonly platform: string;
  readonly bridgeVersion: number;
  readonly features: readonly string[];
  readonly rememberLogin: boolean;
}

interface Waiter {
  readonly resolve: (value: unknown) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

let requestSeq = 0;
let handlerBound = false;
const pending = new Map<string, Waiter>();

function getInjectedBridge(): InjectedWebBridge | null {
  if (typeof window === 'undefined') return null;
  try {
    const candidate = (window as unknown as Record<string, unknown>)[BRIDGE_OBJECT_NAME];
    if (!candidate || typeof candidate !== 'object') return null;
    if (typeof (candidate as { postMessage?: unknown }).postMessage !== 'function') return null;
    return candidate as InjectedWebBridge;
  } catch {
    return null;
  }
}

function bindReplyHandler(bridge: InjectedWebBridge): void {
  if (handlerBound) return;
  // 原生异步回复通过注入对象的 onmessage 回调送达；按 id 分发给对应请求。
  bridge.onmessage = (event: { data?: unknown }) => {
    if (typeof event?.data !== 'string') return;
    let response: BridgeResponse;
    try {
      response = JSON.parse(event.data) as BridgeResponse;
    } catch {
      return;
    }
    if (typeof response.id !== 'string') return;
    const waiter = pending.get(response.id);
    if (!waiter) return;
    pending.delete(response.id);
    clearTimeout(waiter.timer);
    waiter.resolve(response.ok === true ? response.data ?? null : null);
  };
  handlerBound = true;
}

function request<T>(
  type: string,
  payload?: Record<string, unknown>,
  timeoutMs: number = REQUEST_TIMEOUT_MS,
): Promise<T | null> {
  const bridge = getInjectedBridge();
  if (!bridge) return Promise.resolve(null);
  bindReplyHandler(bridge);
  return new Promise<T | null>((resolve) => {
    requestSeq += 1;
    const id = `r${Date.now().toString(36)}-${requestSeq}`;
    const timer = setTimeout(() => {
      pending.delete(id);
      resolve(null);
    }, timeoutMs);
    pending.set(id, {
      resolve: (value) => resolve(value as T | null),
      timer,
    });
    try {
      const body: BridgeRequest = payload ? { id, type, payload } : { id, type };
      bridge.postMessage(JSON.stringify(body));
    } catch {
      pending.delete(id);
      clearTimeout(timer);
      resolve(null);
    }
  });
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : null;
}

export interface HailuoAppBridge {
  /** 当前页面是否处于 App 原生 WebView 桥接环境 */
  isAvailable(): boolean;
  getCapabilities(): Promise<AppBridgeCapabilities | null>;
  /** W1：一次性领取原生首屏输入的登录凭据（领取后原生立即清除内存中的密码） */
  consumeInitialLogin(): Promise<AppLoginCredentials | null>;
  /** W1：已有登录态或已自动登录时丢弃首屏凭据，避免误用 */
  discardInitialLogin(): Promise<void>;
  /** W2：从 Android Keystore 加密存储读取当前节点的站主 JWT */
  loadSessionJwt(): Promise<string | null>;
  /** W2：设置登录页「保持登录 24 小时」开关（新版原生端支持；普通浏览器/旧版原生为空操作） */
  setRememberLogin(remember: boolean): Promise<void>;
  /** W2：把登录成功的 JWT 交给原生加密存储（由原生按「保持登录」开关决定是否保存） */
  saveSession(jwt: string): Promise<boolean>;
  /** W2：退出登录 / 401 时清除原生存储的 JWT */
  clearSession(): Promise<void>;
  /** W3：把 Blob 分块交给原生保存到系统下载目录（App 内替代 WebView 失效的 a[download]） */
  saveFile(fileName: string, mime: string, blob: Blob): Promise<boolean>;
  /** 页内下拉刷新（hailuo:pull-refresh）处理结束：单向通知原生收起刷新指示（无桥接时为空操作） */
  notifyPullRefreshDone(): void;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode(...bytes.subarray(i, Math.min(i + step, bytes.length)));
  }
  return btoa(binary);
}

export const appBridge: HailuoAppBridge = {
  isAvailable(): boolean {
    return getInjectedBridge() !== null;
  },

  async getCapabilities(): Promise<AppBridgeCapabilities | null> {
    const data = asRecord(await request<unknown>('getCapabilities'));
    if (!data || data.platform !== 'android') return null;
    const bridgeVersion = typeof data.bridgeVersion === 'number' ? data.bridgeVersion : 0;
    if (bridgeVersion < 1) return null;
    const features = Array.isArray(data.features)
      ? data.features.filter((item): item is string => typeof item === 'string')
      : [];
    return {
      platform: 'android',
      bridgeVersion,
      features,
      rememberLogin: data.rememberLogin === true,
    };
  },

  async consumeInitialLogin(): Promise<AppLoginCredentials | null> {
    const data = asRecord(await request<unknown>('consumeInitialLogin'));
    if (!data) return null;
    const username = typeof data.username === 'string' ? data.username.trim() : '';
    const password = typeof data.password === 'string' ? data.password : '';
    if (!username || !password) return null;
    return { username, password };
  },

  async discardInitialLogin(): Promise<void> {
    await request<unknown>('discardInitialLogin', undefined, 1000);
  },

  async loadSessionJwt(): Promise<string | null> {
    const data = asRecord(await request<unknown>('sessionGet', undefined, 1500));
    const token = data && typeof data.token === 'string' ? data.token.trim() : '';
    return token.length > 0 ? token : null;
  },

  async setRememberLogin(remember: boolean): Promise<void> {
    await request<unknown>('setRememberLogin', { remember: remember === true }, 1000);
  },

  async saveSession(jwt: string): Promise<boolean> {
    if (!jwt) return false;
    const data = asRecord(await request<unknown>('sessionSet', { token: jwt }));
    return data?.stored === true;
  },

  async clearSession(): Promise<void> {
    await request<unknown>('sessionClear', undefined, 1000);
  },

  notifyPullRefreshDone(): void {
    const bridge = getInjectedBridge();
    if (!bridge) return;
    try {
      bridge.postMessage(JSON.stringify({ type: 'pullRefreshDone' }));
    } catch {
      /* 原生桥不可用时忽略，不影响页面刷新结果 */
    }
  },

  async saveFile(fileName: string, mime: string, blob: Blob): Promise<boolean> {
    if (!getInjectedBridge()) return false;
    if (!fileName || blob.size < 0 || blob.size > MAX_FILE_BYTES) return false;
    const begin = asRecord(
      await request<unknown>(
        'fileSaveBegin',
        {
          name: fileName,
          mime: mime || blob.type || 'application/octet-stream',
          size: blob.size,
        },
        3000,
      ),
    );
    if (!begin) return false;
    try {
      for (let offset = 0; offset < blob.size; offset += FILE_CHUNK_BYTES) {
        const slice = blob.slice(offset, Math.min(offset + FILE_CHUNK_BYTES, blob.size));
        const bytes = new Uint8Array(await slice.arrayBuffer());
        const ack = asRecord(
          await request<unknown>('fileSaveChunk', { data: bytesToBase64(bytes) }, 15000),
        );
        if (!ack) {
          await request<unknown>('fileSaveAbort', undefined, 1000);
          return false;
        }
      }
      const done = asRecord(await request<unknown>('fileSaveCommit', undefined, 20000));
      return done?.saved === true;
    } catch {
      await request<unknown>('fileSaveAbort', undefined, 1000);
      return false;
    }
  },
};
