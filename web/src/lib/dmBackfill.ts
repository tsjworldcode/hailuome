/**
 * DM-RELIABILITY-C：旧会话发现与离线历史回补。
 *
 * 设计要点：
 * - 收发两侧各自维护游标，每轮每方向最多请求一页；任一方向结束/失败不阻断另一方向。
 * - 摘要独立于正文缓存：解密失败、正文配额不足时仍能发现会话与未读。
 * - 回补只解密分类/摘要，不写正文缓存、不预取附件；用户打开会话时再按需解密正文。
 * - 进度与摘要同在 sessionStorage，关闭标签/退出即清；缓存为空但游标尚存时强制从首页重新发现。
 */
import type { createWorkerAClient, DmMessageItem } from './workerA';
import {
  DM_KEYSET_CURSOR_RE,
  DmListCursorError,
  LEGACY_ISO_CURSOR_RE,
} from './dmListCursor';
import {
  emptyDmBackfillState,
  getDmBackfillState,
  listDmPlaintexts,
  listDmSummaryRecords,
  resetDmBackfillState as resetStoredDmBackfillState,
  saveDmBackfillState,
  type DmBackfillStateRecord,
} from './dmLocalDb';
import {
  syncInboxBackfillPage,
  syncOutboxBackfillPage,
} from './dmService';

type WorkerAClient = ReturnType<typeof createWorkerAClient>;

let roundInFlight = false;

export function isDmBackfillComplete(state: DmBackfillStateRecord): boolean {
  return state.inbox.done && state.outbox.done;
}

export function getDmBackfillPersistentError(state: DmBackfillStateRecord): string | null {
  if (state.inbox.error) return state.inbox.error;
  if (state.outbox.error) return state.outbox.error;
  return null;
}

export async function getDmBackfillSnapshot(): Promise<DmBackfillStateRecord> {
  return getDmBackfillState();
}

/** 丢弃本次扫描进度（重新同步/切换账号用）；不清正文与摘要，重扫按 ID 去重覆盖。 */
export async function resetDmBackfillProgress(): Promise<DmBackfillStateRecord> {
  await resetStoredDmBackfillState();
  return getDmBackfillState();
}

/**
 * 用首屏最近一页的返回初始化某方向进度。
 * 若该方向已由回补推进则不覆盖；旧版服务的 ISO 游标直接丢弃并停止该方向。
 */
export async function seedDmBackfillDirection(
  direction: 'inbox' | 'outbox',
  page: { hasMore: boolean; nextCursor: string | null },
): Promise<DmBackfillStateRecord> {
  const state = await getDmBackfillState();
  if (state[direction].started) return state;
  // 保留 syncInboxMessages 写入的增量同步位置/追赶字段，只初始化回补进度
  const prev = state[direction];
  if (!page.hasMore) {
    state[direction] = { ...prev, started: true, done: true, cursor: null, error: '' };
  } else {
    const cursor = (page.nextCursor ?? '').trim();
    if (DM_KEYSET_CURSOR_RE.test(cursor)) {
      state[direction] = { ...prev, started: true, done: false, cursor, error: '' };
    } else if (LEGACY_ISO_CURSOR_RE.test(cursor)) {
      // 旧版 Worker A 回滚场景：不兼容游标丢弃，停止继续翻页（正文已由首屏展示）。
      state[direction] = { ...prev, started: true, done: true, cursor: null, error: '' };
    } else {
      throw new DmListCursorError('DM_LIST_CURSOR_CORRUPT', '首屏分页游标格式无效');
    }
  }
  await saveDmBackfillState(state);
  return state;
}

export interface DmBackfillRoundOptions {
  /** 登录会话/页面仍有效；false 时取消并丢弃本次结果，不落盘。 */
  readonly isCurrent?: () => boolean;
}

export interface DmBackfillRoundResult {
  readonly busy: boolean;
  readonly cancelled: boolean;
  readonly state: DmBackfillStateRecord;
  readonly inboxItems: readonly DmMessageItem[];
  readonly inboxUndecryptableIds: readonly string[];
  readonly inboxExpiredSignalIds: readonly string[];
  readonly outboxItems: readonly DmMessageItem[];
  readonly processedInbox: number;
  readonly processedOutbox: number;
  readonly errors: { readonly inbox?: string; readonly outbox?: string };
}

/**
 * 执行一轮回补：收/发各最多一页。
 * - 单方向网络异常仅记录本轮错误，保留游标下轮续跑；
 * - 游标损坏/无进展写入 persistent error，等待用户重新同步；
 * - 取消时丢弃已处理的页，不保存进度。
 */
export async function runDmBackfillRound(
  client: WorkerAClient,
  passwordHash: string,
  options?: DmBackfillRoundOptions,
): Promise<DmBackfillRoundResult> {
  const isCurrent = options?.isCurrent ?? (() => true);
  if (roundInFlight) {
    return {
      busy: true,
      cancelled: false,
      state: await getDmBackfillState(),
      inboxItems: [],
      inboxUndecryptableIds: [],
      inboxExpiredSignalIds: [],
      outboxItems: [],
      processedInbox: 0,
      processedOutbox: 0,
      errors: {},
    };
  }
  roundInFlight = true;
  const errors: { inbox?: string; outbox?: string } = {};
  let cancelled = false;
  let inboxItems: readonly DmMessageItem[] = [];
  let inboxUndecryptableIds: readonly string[] = [];
  let inboxExpiredSignalIds: readonly string[] = [];
  let outboxItems: readonly DmMessageItem[] = [];
  let processedInbox = 0;
  let processedOutbox = 0;
  try {
    if (!isCurrent()) {
      return {
        busy: false,
        cancelled: true,
        state: await getDmBackfillState(),
        inboxItems,
        inboxUndecryptableIds,
        inboxExpiredSignalIds,
        outboxItems,
        processedInbox,
        processedOutbox,
        errors,
      };
    }
    let state = await getDmBackfillState();
    // 缓存被清空（手动清本地数据/会话过期）但游标残留：禁止凭旧游标跳过，重置后从首页重新发现。
    const hasProgress =
      state.inbox.started || state.inbox.done || state.inbox.cursor ||
      state.outbox.started || state.outbox.done || state.outbox.cursor;
    if (hasProgress) {
      const [plaintexts, summaries] = await Promise.all([
        listDmPlaintexts().catch(() => []),
        listDmSummaryRecords().catch(() => []),
      ]);
      if (plaintexts.length === 0 && summaries.length === 0) {
        state = emptyDmBackfillState();
        await saveDmBackfillState(state);
      }
    }

    // ── 收件箱：一轮最多一页 ──────────────────────────────────────────
    const inboxState = state.inbox;
    if (!inboxState.done && !inboxState.error) {
      try {
        if (!isCurrent()) {
          cancelled = true;
        } else if (!inboxState.started || inboxState.cursor) {
          const page = await syncInboxBackfillPage(
            client,
            passwordHash,
            inboxState.started ? inboxState.cursor : null,
            { isCurrent },
          );
          if (page.cancelled || !isCurrent()) {
            cancelled = true;
          } else {
            inboxItems = page.items;
            inboxUndecryptableIds = page.undecryptableInboxMessageIds;
            inboxExpiredSignalIds = page.expiredSignalIds;
            processedInbox = page.items.length + page.expiredSignalIds.length +
              page.undecryptableInboxMessageIds.length;
            state.inbox = {
              ...inboxState,
              started: true,
              done: !page.hasMore || page.discardedLegacyCursor,
              cursor: page.hasMore && !page.discardedLegacyCursor ? page.nextCursor : null,
              error: '',
            };
            await saveDmBackfillState(state);
          }
        } else {
          // started 且无游标但未 done：状态异常，按结束处理避免死循环。
          state.inbox = { ...inboxState, done: true, cursor: null };
          await saveDmBackfillState(state);
        }
      } catch (err) {
        if (err instanceof DmListCursorError) {
          state.inbox = { ...state.inbox, started: true, error: err.code };
          await saveDmBackfillState(state);
          errors.inbox = err.code;
        } else {
          errors.inbox = err instanceof Error ? err.message : 'BACKFILL_FAILED';
        }
      }
    }

    // ── 发件箱：独立推进，失败不阻断收件已完成的结果 ────────────────────
    if (!cancelled && !isCurrent()) cancelled = true;
    if (!cancelled) {
      const outboxState = state.outbox;
      if (!outboxState.done && !outboxState.error) {
        try {
          if (!outboxState.started || outboxState.cursor) {
            const page = await syncOutboxBackfillPage(
              client,
              passwordHash,
              outboxState.started ? outboxState.cursor : null,
              { isCurrent },
            );
            if (page.cancelled || !isCurrent()) {
              cancelled = true;
            } else {
              outboxItems = page.items;
              processedOutbox = page.items.length;
              state.outbox = {
                ...outboxState,
                started: true,
                done: !page.hasMore || page.discardedLegacyCursor,
                cursor: page.hasMore && !page.discardedLegacyCursor ? page.nextCursor : null,
                error: '',
              };
              await saveDmBackfillState(state);
            }
          } else {
            state.outbox = { ...outboxState, done: true, cursor: null };
            await saveDmBackfillState(state);
          }
        } catch (err) {
          if (err instanceof DmListCursorError) {
            state.outbox = { ...state.outbox, started: true, error: err.code };
            await saveDmBackfillState(state);
            errors.outbox = err.code;
          } else {
            errors.outbox = err instanceof Error ? err.message : 'BACKFILL_FAILED';
          }
        }
      }
    }

    return {
      busy: false,
      cancelled,
      state,
      inboxItems: cancelled ? [] : inboxItems,
      inboxUndecryptableIds: cancelled ? [] : inboxUndecryptableIds,
      inboxExpiredSignalIds: cancelled ? [] : inboxExpiredSignalIds,
      outboxItems: cancelled ? [] : outboxItems,
      processedInbox: cancelled ? 0 : processedInbox,
      processedOutbox: cancelled ? 0 : processedOutbox,
      errors,
    };
  } finally {
    roundInFlight = false;
  }
}
