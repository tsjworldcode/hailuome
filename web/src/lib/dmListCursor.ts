/**
 * DM-RELIABILITY-B：Web 侧私信列表分页游标校验。
 *
 * 新服务端游标为 `dm1.<base64url>`，客户端原样传回、不解析内部内容；
 * 这里只负责识别损坏、重复/无进展以及旧版服务回滚返回的旧 ISO 游标。
 */
export type DmListCursorErrorCode = 'DM_LIST_CURSOR_CORRUPT' | 'DM_LIST_CURSOR_STALLED';

export class DmListCursorError extends Error {
  readonly code: DmListCursorErrorCode;
  readonly recoverable = true;

  constructor(code: DmListCursorErrorCode, message: string) {
    super(message);
    this.name = 'DmListCursorError';
    this.code = code;
  }
}

export interface DmListPage<T> {
  readonly items: readonly T[];
  readonly has_more: boolean;
  readonly cursor: string | null;
}

export interface DmListPageProgress<T> {
  readonly items: readonly T[];
  readonly nextCursor: string | null;
  readonly hasMore: boolean;
  /** 旧版 Worker A 返回了不兼容的 ISO 游标：本次游标已丢弃，停止继续翻页并回到首页重新同步。 */
  readonly discardedLegacyCursor: boolean;
}

/** 与服务端 `dmMessageCursor.ts` 生成格式保持一致；客户端仅做格式校验，不解析内容。 */
export const DM_KEYSET_CURSOR_RE = /^dm1\.[A-Za-z0-9_-]+$/;
const DM_CURSOR_MAX_LENGTH = 1024;
export const LEGACY_ISO_CURSOR_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/;

function corrupt(reason: string): DmListCursorError {
  return new DmListCursorError('DM_LIST_CURSOR_CORRUPT', `私信分页游标无效：${reason}`);
}

function stalled(reason: string): DmListCursorError {
  return new DmListCursorError('DM_LIST_CURSOR_STALLED', `私信分页没有进展：${reason}`);
}

export type DmHistorySideState =
  | { readonly status: 'not_started' }
  | { readonly status: 'continuing'; readonly cursor: string }
  | { readonly status: 'done' };

export interface DmHistoryCursorState {
  readonly inbox: DmHistorySideState;
  readonly outbox: DmHistorySideState;
}

/**
 * 解析 Web 历史组合游标 `inbox~outbox` 为两侧显式状态（E）：
 * - `cursor` 为 null/空 → 首轮，两侧均为 not_started；
 * - 已返回的复合游标里空分段代表该侧已结束（done），不再请求；
 * - 非空分段必须是服务端 `dm1.` 不透明游标，视为 continuing。
 */
export function parseDmHistoryCursor(cursor: string | null | undefined): DmHistoryCursorState {
  if (!cursor) {
    return {
      inbox: { status: 'not_started' },
      outbox: { status: 'not_started' },
    };
  }
  const parts = cursor.split('~');
  if (parts.length > 2) {
    throw corrupt('组合游标分隔符数量异常');
  }
  const check = (raw: string): DmHistorySideState => {
    // 非空复合游标中，空分段表示该方向已结束；旧实现误当“未开始”导致结束侧反复请求。
    if (!raw) return { status: 'done' };
    if (!DM_KEYSET_CURSOR_RE.test(raw)) throw corrupt('组合游标分段格式无效');
    return { status: 'continuing', cursor: raw };
  };
  return {
    inbox: check(parts[0] ?? ''),
    outbox: check(parts[1] ?? ''),
  };
}

/** 序列化两侧状态：任一方向仍可继续时返回 `inboxCursor~outboxCursor`（结束侧留空），全部结束返回 null。 */
export function serializeDmHistoryCursor(state: DmHistoryCursorState): string | null {
  const inbox = state.inbox.status === 'continuing' ? state.inbox.cursor : '';
  const outbox = state.outbox.status === 'continuing' ? state.outbox.cursor : '';
  if (!inbox && !outbox) return null;
  return `${inbox}~${outbox}`;
}

/**
 * 校验单方向一页的游标并给出下一步。
 * - 尾页：丢弃（忽略）cursor，固定结束；
 * - `has_more` 但 cursor 缺失/格式错 → 可恢复错误；
 * - 返回旧 ISO 游标 → 视为旧服务回滚，丢弃并停止翻页；
 * - 新游标与上页相同或无 items → 可恢复错误，避免死循环。
 */
export function advanceDmListPage<T>(
  page: DmListPage<T> | null | undefined,
  previousCursor: string | null,
): DmListPageProgress<T> {
  if (
    !page ||
    typeof page !== 'object' ||
    !Array.isArray(page.items) ||
    typeof page.has_more !== 'boolean'
  ) {
    throw corrupt('响应结构不完整');
  }
  const rawCursor = (page as { cursor?: unknown }).cursor;
  if (rawCursor !== null && rawCursor !== undefined && typeof rawCursor !== 'string') {
    throw corrupt('cursor 类型错误');
  }
  const serverCursor = typeof rawCursor === 'string' ? rawCursor.trim() : '';
  if (!page.has_more) {
    return { items: page.items, nextCursor: null, hasMore: false, discardedLegacyCursor: false };
  }
  if (!serverCursor) throw corrupt('has_more 缺少 cursor');
  if (serverCursor.length > DM_CURSOR_MAX_LENGTH || serverCursor.includes('~')) {
    throw corrupt('cursor 长度或分隔符不合法');
  }
  if (!DM_KEYSET_CURSOR_RE.test(serverCursor)) {
    if (LEGACY_ISO_CURSOR_RE.test(serverCursor)) {
      return { items: page.items, nextCursor: null, hasMore: false, discardedLegacyCursor: true };
    }
    throw corrupt('cursor 格式不合法');
  }
  if (previousCursor && serverCursor === previousCursor) {
    throw stalled('游标与上一页相同');
  }
  if (page.items.length === 0) {
    throw stalled('has_more 但本页没有记录');
  }
  return {
    items: page.items,
    nextCursor: serverCursor,
    hasMore: true,
    discardedLegacyCursor: false,
  };
}
