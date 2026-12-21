/**
 * REMOTE-IMAGE-PROXY-1：跨节点图片虚拟 key。
 *
 * 远端帖 image_urls 指向远端 Worker B `/img/<storageKey>`；受保护档下浏览器无法跨域取远端
 * 粉丝 Token/票据。前端把远端图片改写成当前节点 `/img/remote:<base64url(origin)>.<base64url(storageKey)>`，
 * 由当前节点 Worker B 校验本地票据/Token 后经 Worker A 服务端带 Token 拉取并流式返回。
 */
const REMOTE_IMAGE_KEY_PREFIX = 'remote:';
const STORAGE_KEY_PATTERN = /^(?:kv|r2|b2|filebase):img_[A-Za-z0-9_-]{8,128}$/;

function normalizePeerOrigin(raw: string): string {
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return '';
    if (u.username || u.password) return '';
    if (u.pathname !== '/' || u.search || u.hash) return '';
    return u.origin;
  } catch {
    return '';
  }
}

function encodeUtf8Base64Url(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function decodeUtf8Base64Url(value: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) return '';
  const padded = value.replace(/-/g, '+').replace(/_/g, '/');
  const pad = (4 - (padded.length % 4)) % 4;
  const binary = atob(padded + '='.repeat(pad));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

/** 是否合法的远端图片 storage key（kv:/r2:/b2:/filebase: 前缀 + 安全字符）。 */
export function isRemoteImageStorageKey(value: string): boolean {
  return typeof value === 'string' && STORAGE_KEY_PATTERN.test(value);
}

/** 编码远端图片为当前节点虚拟 key；非法输入返回空串。 */
export function encodeRemoteImageKey(nodeUrl: string, storageKey: string): string {
  const origin = normalizePeerOrigin(nodeUrl);
  const key = typeof storageKey === 'string' ? storageKey.trim() : '';
  if (!origin || !isRemoteImageStorageKey(key)) return '';
  return `${REMOTE_IMAGE_KEY_PREFIX}${encodeUtf8Base64Url(origin)}.${encodeUtf8Base64Url(key)}`;
}

/** 解析虚拟 key；非法返回 null。 */
export function decodeRemoteImageKey(
  proxyKey: string,
): { nodeUrl: string; storageKey: string } | null {
  if (typeof proxyKey !== 'string' || !proxyKey.startsWith(REMOTE_IMAGE_KEY_PREFIX)) return null;
  const rest = proxyKey.slice(REMOTE_IMAGE_KEY_PREFIX.length);
  const dot = rest.indexOf('.');
  if (dot <= 0 || dot !== rest.lastIndexOf('.')) return null;
  try {
    const nodeUrl = normalizePeerOrigin(decodeUtf8Base64Url(rest.slice(0, dot)));
    const storageKey = decodeUtf8Base64Url(rest.slice(dot + 1));
    if (!nodeUrl || !isRemoteImageStorageKey(storageKey)) return null;
    return { nodeUrl, storageKey };
  } catch {
    return null;
  }
}
