/**
 * DM-RELIABILITY-B：私信收/发箱列表分页游标。
 *
 * 新游标 `dm1.<base64url>` 编码末条返回记录的 (created_at, message_id)，
 * 用两列同向降序键集分页避免同时间戳跨页丢记录；不包含旧组合分隔符 `~`。
 * 兼容旧客户端传入的 ISO 8601 `created_at` 游标（无 message_id，沿用旧边界）。
 */
export type DmListCursor =
  | { readonly kind: 'keyset'; readonly created_at: string; readonly message_id: string }
  | { readonly kind: 'legacy'; readonly created_at: string };

const CURSOR_PREFIX = 'dm1.';
const CURSOR_MAX_LENGTH = 1024;
const ISO_TIME_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

function base64UrlEncode(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64UrlDecode(encoded: string): string | null {
  const pad = encoded.length % 4 === 0 ? '' : '='.repeat(4 - (encoded.length % 4));
  try {
    const bin = atob(encoded.replace(/-/g, '+').replace(/_/g, '/') + pad);
    const bytes = Uint8Array.from(bin, (ch) => ch.charCodeAt(0));
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    return null;
  }
}

function isValidIsoTime(value: string): boolean {
  return ISO_TIME_RE.test(value) && Number.isFinite(Date.parse(value));
}

/** 生成新不透明游标；输入为当前页最后一条返回记录的排序键。 */
export function encodeDmListCursor(createdAt: string, messageId: string): string {
  return `${CURSOR_PREFIX}${base64UrlEncode(JSON.stringify([createdAt, messageId]))}`;
}

/**
 * 解析请求游标：
 * - 未提供（undefined）→ 首页（cursor: null）
 * - 新 `dm1.` 游标 → 键集分页
 * - 旧 ISO 8601 游标 → 旧边界兼容
 * - 其他（含空串、超长、损坏、含 `~`）→ ok:false，由路由返回 400 BAD_REQUEST
 */
export function parseDmListCursor(
  raw: string | undefined,
): { readonly ok: true; readonly cursor: DmListCursor | null } | { readonly ok: false } {
  if (raw === undefined) return { ok: true, cursor: null };
  const value = raw.trim();
  if (!value || value.length > CURSOR_MAX_LENGTH) return { ok: false };
  if (value.startsWith(CURSOR_PREFIX)) {
    const encoded = value.slice(CURSOR_PREFIX.length);
    if (!encoded || !BASE64URL_RE.test(encoded)) return { ok: false };
    const json = base64UrlDecode(encoded);
    if (json === null) return { ok: false };
    let parsed: unknown;
    try {
      parsed = JSON.parse(json) as unknown;
    } catch {
      return { ok: false };
    }
    if (!Array.isArray(parsed) || parsed.length !== 2) return { ok: false };
    const [createdAt, messageId] = parsed;
    if (
      typeof createdAt !== 'string' ||
      typeof messageId !== 'string' ||
      !isValidIsoTime(createdAt) ||
      !messageId.trim() ||
      messageId.length > 256 ||
      // 控制字符会破坏日志/调试与下游比较，直接拒绝
      /[\u0000-\u001f\u007f]/.test(messageId)
    ) {
      return { ok: false };
    }
    return { ok: true, cursor: { kind: 'keyset', created_at: createdAt, message_id: messageId } };
  }
  // 旧游标只有 created_at；同时间戳缺少 ID 边界，升级后需从首页重新补齐。
  if (!isValidIsoTime(value)) return { ok: false };
  return { ok: true, cursor: { kind: 'legacy', created_at: value } };
}
