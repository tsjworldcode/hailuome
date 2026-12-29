/**
 * M10-4 / M10-5c：私信敏感数据仅存 sessionStorage — 关闭标签页即清除（共用电脑优先）。
 *
 * 身份私钥（X25519）、会话 AES 密钥、已解密明文均不入 IndexedDB；
 * 登出或 clearAll 时显式清除；登录时 purge 旧版 IDB 残留。
 */
import { bytesToHex, hexToBytes } from '@hailuo/shared-utils';
import { DM_VOLATILE_SS_KEYS } from './dmSession';
import { openDb, __STORE__ } from './localDb';

const DM_IDENTITY_ID = 'default';

const SK = DM_VOLATILE_SS_KEYS;

export interface DmIdentityRecord {
  readonly id: typeof DM_IDENTITY_ID;
  readonly public_key_hex: string;
  readonly private_key_hex: string;
}

export interface DmSessionKeyRecord {
  readonly key_id: string;
  readonly conversation_id: string;
  readonly key_epoch: number;
  readonly peer_handle: string;
  readonly message_key_hex: string;
  /**
   * 发送侧 ephemeral 公钥（信封 `ephemeral_pubkey`）。
   * MSG-FIX-3：receive/hydrate/rewrap 写缓存时必须 merge 保留，不可整行覆盖抹掉。
   */
  readonly ephemeral_pubkey_hex?: string;
  /** 发送侧 ephemeral 私钥；与 pubkey 成对，仅本机 sessionStorage。 */
  readonly ephemeral_private_key_hex?: string;
  /** KEY-ROTATE-RECIPIENT-1：该会话钥创建时的目标收件人 dm_pubkey（用于检测对端换身份） */
  readonly recipient_dm_pubkey_hex?: string;
}

export interface DmPlaintextRecord {
  /** 仅在当前标签页保留待加载附件的原信封，渲染气泡后再下载，不存附件明文。 */
  readonly deferredMedia?: import('./workerA').DmMessageItem;
  /** 历史页返回时附带的收件状态。 */
  readonly unread?: boolean;
  readonly message_id: string;
  readonly conversation_id: string;
  readonly peer_handle: string;
  readonly direction: 'inbox' | 'outbox';
  readonly plaintext: string;
  readonly created_at: string;
  /** MM-4：解密后的图片 blob URL（会话级，关闭标签页失效）。 */
  readonly media?: readonly DmMediaView[];
  /** MSG-FIX-2：出件箱投递态（仅 direction=outbox 有意义）。 */
  readonly delivery_status?: 'pending' | 'sent' | 'failed';
  /** D：本地明文缓存写入失败（仅提示缓存不可用，不改变已确认的投递结果）。 */
  readonly local_cache_failed?: boolean;
  /** D：出件箱状态回写失败，待后续补写；不代表投递失败。 */
  readonly status_sync_pending?: boolean;
  /** D：请求无响应/结果未知，保留原信封等待核对，不伪造送达也不当失败重签。 */
  readonly delivery_uncertain?: boolean;
}

/** D：明文缓存上限（仅缓存可重新从 D1 解密取回的正文，超出淘汰最旧条目）。 */
export const DM_PLAINTEXT_CACHE_MAX_ENTRIES = 600;
export const DM_PLAINTEXT_CACHE_MAX_CHARS = 1_200_000;

function plaintextEntrySize(record: DmPlaintextRecord): number {
  return record.plaintext.length + (record.media?.length ? 64 : 0) +
    (record.deferredMedia ? JSON.stringify(record.deferredMedia).length : 0);
}

function trimPlaintextMap(
  map: Record<string, DmPlaintextRecord>,
  protectId?: string,
): Record<string, DmPlaintextRecord> {
  const entries = Object.entries(map);
  if (entries.length <= DM_PLAINTEXT_CACHE_MAX_ENTRIES) {
    const total = entries.reduce((sum, [, r]) => sum + plaintextEntrySize(r), 0);
    if (total <= DM_PLAINTEXT_CACHE_MAX_CHARS) return map;
  }
  // 保留刚写入的条目，其余按时间从新到旧保留，正文可随时从 D1 重新解密。
  const sorted = entries.sort((a, b) => {
    if (a[0] === protectId) return -1;
    if (b[0] === protectId) return 1;
    return (b[1].created_at || '').localeCompare(a[1].created_at || '');
  });
  const next: Record<string, DmPlaintextRecord> = {};
  let count = 0;
  let chars = 0;
  for (const [id, record] of sorted) {
    const size = plaintextEntrySize(record);
    if (
      id !== protectId &&
      (count >= DM_PLAINTEXT_CACHE_MAX_ENTRIES || chars + size > DM_PLAINTEXT_CACHE_MAX_CHARS)
    ) {
      continue;
    }
    next[id] = record;
    count += 1;
    chars += size;
  }
  return next;
}

export interface DmMediaView {
  readonly media_id: string;
  readonly mime: string;
  readonly width?: number;
  readonly height?: number;
  /** M10-P3：语音条时长（毫秒），仅 audio/*。 */
  readonly duration_ms?: number;
  readonly object_url?: string;
}

function sessionKeyId(conversationId: string, keyEpoch: number): string {
  return `${conversationId}:${keyEpoch}`;
}

function ss(): Storage | null {
  if (typeof window === 'undefined') return null;
  return window.sessionStorage;
}

function readJson<T>(key: string, fallback: T): T {
  const store = ss();
  if (!store) return fallback;
  const raw = store.getItem(key);
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function writeJson(key: string, value: unknown): void {
  const store = ss();
  if (!store) return;
  store.setItem(key, JSON.stringify(value));
}
export async function purgeLegacyDmIdbStores(): Promise<void> {
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const t = db.transaction(
        [__STORE__.DM_IDENTITY, __STORE__.DM_SESSION_KEYS, __STORE__.DM_PLAINTEXT],
        'readwrite',
      );
      t.objectStore(__STORE__.DM_IDENTITY).clear();
      t.objectStore(__STORE__.DM_SESSION_KEYS).clear();
      t.objectStore(__STORE__.DM_PLAINTEXT).clear();
      t.oncomplete = () => resolve();
      t.onerror = () => reject(t.error ?? new Error('purgeLegacyDmIdbStores 失败'));
    });
  } catch {
    // IDB 不可用时不阻断登录
  }
}

export async function getDmIdentity(): Promise<DmIdentityRecord | null> {
  return readJson<DmIdentityRecord | null>(SK.IDENTITY, null);
}

export async function saveDmIdentity(record: Omit<DmIdentityRecord, 'id'>): Promise<void> {
  writeJson(SK.IDENTITY, { id: DM_IDENTITY_ID, ...record });
}

export async function getDmSessionKey(
  conversationId: string,
  keyEpoch: number,
): Promise<DmSessionKeyRecord | null> {
  const map = readJson<Record<string, DmSessionKeyRecord>>(SK.SESSION_KEYS, {});
  return map[sessionKeyId(conversationId, keyEpoch)] ?? null;
}

export async function saveDmSessionKey(record: DmSessionKeyRecord): Promise<void> {
  const map = readJson<Record<string, DmSessionKeyRecord>>(SK.SESSION_KEYS, {});
  map[record.key_id] = record;
  writeJson(SK.SESSION_KEYS, map);
}

export async function listDmSessionKeys(): Promise<DmSessionKeyRecord[]> {
  const map = readJson<Record<string, DmSessionKeyRecord>>(SK.SESSION_KEYS, {});
  return Object.values(map);
}

export async function saveDmPlaintext(record: DmPlaintextRecord): Promise<void> {
  const map = readJson<Record<string, DmPlaintextRecord>>(SK.PLAINTEXT, {});
  map[record.message_id] = record;
  writeJson(SK.PLAINTEXT, trimPlaintextMap(map, record.message_id));
}

export async function getDmPlaintext(messageId: string): Promise<DmPlaintextRecord | null> {
  const map = readJson<Record<string, DmPlaintextRecord>>(SK.PLAINTEXT, {});
  return map[messageId] ?? null;
}

export async function listDmPlaintexts(): Promise<DmPlaintextRecord[]> {
  const map = readJson<Record<string, DmPlaintextRecord>>(SK.PLAINTEXT, {});
  return Object.values(map);
}

/** M10-5a：localData 导入时批量写回已解密私信（仅当前标签 sessionStorage） */
export async function bulkPutDmPlaintexts(items: readonly DmPlaintextRecord[]): Promise<void> {
  const map = readJson<Record<string, DmPlaintextRecord>>(SK.PLAINTEXT, {});
  for (const item of items) {
    map[item.message_id] = item;
  }
  writeJson(SK.PLAINTEXT, trimPlaintextMap(map, items[items.length - 1]?.message_id));
}

export async function deleteDmPlaintextByConversation(conversationId: string): Promise<void> {
  const map = readJson<Record<string, DmPlaintextRecord>>(SK.PLAINTEXT, {});
  for (const [id, row] of Object.entries(map)) {
    if (row.conversation_id === conversationId) delete map[id];
  }
  writeJson(SK.PLAINTEXT, map);
}

export async function deleteDmSessionKeysByConversation(conversationId: string): Promise<void> {
  const map = readJson<Record<string, DmSessionKeyRecord>>(SK.SESSION_KEYS, {});
  for (const [id, row] of Object.entries(map)) {
    if (row.conversation_id === conversationId) delete map[id];
  }
  writeJson(SK.SESSION_KEYS, map);
}

export interface DmSummaryRecord {
  readonly conversation_id: string;
  readonly peer_handle: string;
  readonly last_message_at: string;
  readonly last_message_id: string;
  readonly last_preview: string;
  /** 待确认已读的收件消息 ID（会话列表角标与对齐用，不存正文） */
  readonly unread_message_ids: readonly string[];
}

export interface DmSummaryUpdateInput {
  readonly message_id: string;
  readonly conversation_id: string;
  readonly peer_handle: string;
  readonly direction: 'inbox' | 'outbox';
  readonly created_at: string;
  readonly read_at: string | null;
  readonly preview?: string;
}

function compareMessageOrder(
  aCreated: string,
  aId: string,
  bCreated: string,
  bId: string,
): number {
  return aCreated === bCreated ? aId.localeCompare(bId) : aCreated.localeCompare(bCreated);
}

/** 记录/更新会话轻量摘要：与正文缓存解耦，解密失败或正文配额失败仍能发现会话与未读。 */
export async function recordDmMessageSummary(input: DmSummaryUpdateInput): Promise<void> {
  const map = readJson<Record<string, DmSummaryRecord>>(SK.SUMMARIES, {});
  const prev = map[input.conversation_id];
  const unread = new Set(prev?.unread_message_ids ?? []);
  if (input.direction === 'inbox') {
    if (input.read_at) unread.delete(input.message_id);
    else unread.add(input.message_id);
  }
  const isNewer =
    !prev ||
    compareMessageOrder(
      input.created_at,
      input.message_id,
      prev.last_message_at,
      prev.last_message_id,
    ) >= 0;
  map[input.conversation_id] = {
    conversation_id: input.conversation_id,
    peer_handle: input.peer_handle || prev?.peer_handle || '',
    last_message_at: isNewer ? input.created_at : prev.last_message_at,
    last_message_id: isNewer ? input.message_id : prev.last_message_id,
    last_preview:
      isNewer && input.preview !== undefined
        ? input.preview.slice(0, 80)
        : (prev?.last_preview ?? ''),
    unread_message_ids: [...unread],
  };
  writeJson(SK.SUMMARIES, map);
}

export async function listDmSummaryRecords(): Promise<DmSummaryRecord[]> {
  return Object.values(readJson<Record<string, DmSummaryRecord>>(SK.SUMMARIES, {}));
}

export async function markDmSummaryRead(
  conversationId: string,
  messageIds: readonly string[],
): Promise<void> {
  if (!conversationId || messageIds.length === 0) return;
  const map = readJson<Record<string, DmSummaryRecord>>(SK.SUMMARIES, {});
  const prev = map[conversationId];
  if (!prev) return;
  const drop = new Set(messageIds);
  const remaining = prev.unread_message_ids.filter((id) => !drop.has(id));
  if (remaining.length === prev.unread_message_ids.length) return;
  map[conversationId] = { ...prev, unread_message_ids: remaining };
  writeJson(SK.SUMMARIES, map);
}

export async function deleteDmSummary(conversationId: string): Promise<void> {
  const map = readJson<Record<string, DmSummaryRecord>>(SK.SUMMARIES, {});
  if (!map[conversationId]) return;
  delete map[conversationId];
  writeJson(SK.SUMMARIES, map);
}

export interface DmBackfillDirectionRecord {
  started: boolean;
  done: boolean;
  cursor: string | null;
  /** 游标错误（需重新同步）与瞬时网络失败分开：瞬时失败不落盘 */
  error: string;
  /** 已连续同步到的最新消息位置：后台恢复后增量追赶时作为“已同步过”的边界 */
  synced_head_created_at: string | null;
  synced_head_message_id: string | null;
  /** 增量追赶未完成时的下一页游标与目标最新位置（completed 后清空） */
  catchup_cursor: string | null;
  catchup_target_created_at: string | null;
  catchup_target_message_id: string | null;
}

export interface DmBackfillStateRecord {
  inbox: DmBackfillDirectionRecord;
  outbox: DmBackfillDirectionRecord;
}

function emptyBackfillDirection(): DmBackfillDirectionRecord {
  return {
    started: false,
    done: false,
    cursor: null,
    error: '',
    synced_head_created_at: null,
    synced_head_message_id: null,
    catchup_cursor: null,
    catchup_target_created_at: null,
    catchup_target_message_id: null,
  };
}

export function emptyDmBackfillState(): DmBackfillStateRecord {
  return { inbox: emptyBackfillDirection(), outbox: emptyBackfillDirection() };
}

function normalizeBackfillDirection(raw: unknown): DmBackfillDirectionRecord {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Partial<DmBackfillDirectionRecord>;
  const nullableString = (v: unknown): string | null =>
    typeof v === 'string' && v ? v : null;
  return {
    started: r.started === true,
    done: r.done === true,
    cursor: nullableString(r.cursor),
    error: typeof r.error === 'string' ? r.error : '',
    synced_head_created_at: nullableString(r.synced_head_created_at),
    synced_head_message_id: nullableString(r.synced_head_message_id),
    catchup_cursor: nullableString(r.catchup_cursor),
    catchup_target_created_at: nullableString(r.catchup_target_created_at),
    catchup_target_message_id: nullableString(r.catchup_target_message_id),
  };
}

export async function getDmBackfillState(): Promise<DmBackfillStateRecord> {
  const raw = readJson<Partial<DmBackfillStateRecord> | null>(SK.BACKFILL, null);
  if (!raw || typeof raw !== 'object') return emptyDmBackfillState();
  return {
    inbox: normalizeBackfillDirection(raw.inbox),
    outbox: normalizeBackfillDirection(raw.outbox),
  };
}

export async function saveDmBackfillState(state: DmBackfillStateRecord): Promise<void> {
  writeJson(SK.BACKFILL, state);
}

export async function resetDmBackfillState(): Promise<void> {
  const store = ss();
  if (!store) return;
  store.removeItem(SK.BACKFILL);
}

export function messageKeyToHex(key: Uint8Array): string {
  return bytesToHex(key);
}

export function messageKeyFromHex(hex: string): Uint8Array {
  return hexToBytes(hex);
}
