/** @jsxImportSource preact */
import type { DmEnvelope } from '@hailuo/shared-types';
import { observeUnreadBubbles } from '../lib/dmReadVisibility';
import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { AlertCircle, ChevronLeft, Loader2, MessageSquare, Mic, Paperclip, Phone, RefreshCw, Square, Trash2, UserPlus, X } from 'lucide-preact';
import { ConfirmDialog } from './ConfirmDialog';
import { Contacts } from './Contacts';
import { AddFriendDialog } from './AddFriendDialog';
import { RtcCallOverlay } from './RtcCallOverlay';
import { createWorkerBClient } from '../lib/api';
import { ApiError } from '../lib/errors';
import { getDmKekMaterial, isDmLegacyIdentityPending } from '../lib/dmSession';
import {
  buildConversationSummaries,
  decryptDmMessageItem,
  invalidateDmWrappedKeysCache,
  type DmItemFailure,
  deleteLocalConversation,
  DmArchiveFailedError,
  DmDeliveryFailedError,
  DmTicketExpiredError,
  listPlaintextsForConversation,
  loadOlderDmMessages,
  MAX_DM_VOICE_BYTES,
  MAX_DM_VOICE_DURATION_MS,
  retryDmOutbox,
  sendDmMessage,
  syncInboxMessages,
  syncOutboxMessages,
  type DmConversationSummary,
} from '../lib/dmService';
import { resolveDmPeer } from '../lib/dmPeerResolve';
import { DmListCursorError } from '../lib/dmListCursor';
import { deriveConversationId } from '../lib/dmCrypto';
import { callSession, createDmCallSignalTransport, describeRtcMediaError } from '../lib/rtc';
import { resolvePublicWorkerBBaseUrlSync } from '../lib/deployEnv';
import { revokeDmMediaObjectUrls } from '../lib/messagingMediaClient';
import { refreshUnreadDmCount } from '../lib/dmUnreadStore';
// UX-MSG-LEFT-1：好友请求未读数提示在左栏「加好友」入口上（原通讯录 Tab 角标迁入）
import { unreadFriendRequestCount } from '../lib/friendRequestUnreadStore';
import { emptyDmBackfillState, markDmSummaryRead, type DmBackfillStateRecord, type DmMediaView, type DmPlaintextRecord } from '../lib/dmLocalDb';
import {
  getDmBackfillPersistentError,
  getDmBackfillSnapshot,
  isDmBackfillComplete,
  resetDmBackfillProgress,
  runDmBackfillRound,
  seedDmBackfillDirection,
} from '../lib/dmBackfill';
import { isQuotaExceeded } from '../lib/idbErrors';
import { formatRelativeTime } from '../lib/timeFormat';
import { senderAvatarColors, senderLetter } from '../lib/avatarIdentity';
import { createWorkerAClient } from '../lib/workerA';
import { ownerBaseUrl, ownerCredentialsReady, ownerJwt, useOwnerCredentials } from '../lib/useOwnerCredentials';
import { initLanguage, t } from '../lib/i18n';
import { subscribeMessagingEvents } from '../lib/messagingEventsClient';

/** M-RT-0a：无 SSE 时 1s 拉；M-RT-1：SSE 已连则降为 15s 兜底。 */
const POLL_MS = 1_000;
const POLL_MS_WITH_SSE = 15_000;
const MAX_DM_IMAGE_BYTES = 10 * 1024 * 1024;
/** M-RT-3：滚到"接近底部"的容差阈值（像素），超出则视为用户已向上翻看历史。 */
const DM_BOTTOM_THRESHOLD_PX = 80;
/** M-RT-3：滚到接近顶部时触发"加载更早"的容差阈值（像素）。 */
const DM_TOP_THRESHOLD_PX = 80;

/** DM-RELIABILITY-B：游标损坏/无进展或服务端返回 BAD_REQUEST 都属可恢复的历史分页错误。 */
function isDmHistoryCursorFailure(err: unknown): boolean {
  return err instanceof DmListCursorError || (err instanceof ApiError && err.code === 'BAD_REQUEST');
}

/**
 * M-RT-3 + MSG-FIX-2：发送中占位。
 * 投递失败后 `messageId` 指向本机出件箱行，重试走同信封 `retryDmOutbox`（不重新签发）。
 */
interface DmPendingOutbox {
  readonly tempId: string;
  /** MSG-FIX-2：本机已落库后的真实 message_id；有则重试同信封。 */
  readonly messageId: string | null;
  readonly conversationId: string;
  readonly peerHandle: string;
  readonly plaintext: string;
  readonly createdAt: string;
  readonly media: DmMediaView | null;
  readonly voiceFile: File | null;
  readonly voiceDurationMs: number | null;
  readonly voicePreviewUrl: string | null;
  /** DM-10：保留原始图片 File，重试/新发直接复用；CSP connect-src 不含 blob:，不能靠 fetch(blob URL) 取回。 */
  readonly imageFile?: File | null;
  readonly imagePreviewUrl: string | null;
  /** D：结果未知显示待核对、票据过期保留原结果等用户决定是否新发。 */
  status: 'sending' | 'failed' | 'pending_check' | 'expired';
  /**
   * UX-MSG-SEND-1：占位先上屏、后解析对端 → 网络阶段 input 仍为 null；
   * 解析成功再回填，重试时若仍未回填则按 handle 重新解析。
   */
  readonly input: SendDmInputLike | null;
  /** D：首次存档响应丢失时保留原已签名信封，重试先补存档再投递，不新签第二封。 */
  readonly envelope?: DmEnvelope;
  /** DM-05：存档失败时保留的本地原始记录（明文 + 媒体预览），重试成功后回填发送端气泡。 */
  readonly localRecord?: DmPlaintextRecord;
}

/**
 * M-RT-3：可重发的 send 输入集（retry 路径直接复用，不重新拼装）。
 * 与 dmService.SendDmInput 字段一一对应；显式声明便于 retryDmMessage 复用。
 */
interface SendDmInputLike {
  readonly client: ReturnType<typeof createWorkerAClient>;
  readonly api: ReturnType<typeof createWorkerBClient>;
  readonly senderHandle: string;
  readonly senderWorkerBUrl: string;
  readonly recipientHandle: string;
  readonly recipientWorkerBUrl: string;
  readonly recipientDmPubkey: string;
  readonly passwordHash: string;
}

/**
 * M-RT-3：从 blob URL 反查原 File（仅 image 预览路径需要；voice 已经在 entry.voiceFile 持有）。
 * 旧 blob URL 已被 revoke 时返回 undefined，由调用方走纯文本重发。
 */
async function fetchImageFileFromPreview(previewUrl: string | null): Promise<File | undefined> {
  if (!previewUrl) return undefined;
  try {
    const resp = await fetch(previewUrl);
    if (!resp.ok) return undefined;
    const blob = await resp.blob();
    if (!blob || blob.size === 0) return undefined;
    return new File([blob], 'retry-image', { type: blob.type || 'application/octet-stream' });
  } catch {
    return undefined;
  }
}

function pickVoiceRecorderMime(): string | undefined {
  if (typeof MediaRecorder === 'undefined') return undefined;
  const candidates = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus', 'audio/mp4'];
  return candidates.find((m) => MediaRecorder.isTypeSupported(m));
}

function formatVoiceDuration(ms: number | undefined): string {
  const totalSec = Math.max(0, Math.round((ms ?? 0) / 1000));
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${m}:${s.toString().padStart(2, '0')}`;
}

function DmMediaBubble({
  item,
  imageAlt,
  voiceAlt,
}: {
  readonly item: DmMediaView;
  readonly imageAlt: string;
  readonly voiceAlt: string;
}) {
  if (!item.object_url) return null;
  if (item.mime.startsWith('audio/')) {
    return (
      <div class="mb-2">
        <audio
          controls
          preload="metadata"
          src={item.object_url}
          class="w-full max-w-xs"
          aria-label={voiceAlt}
        />
        {item.duration_ms != null && item.duration_ms > 0 ? (
          <p class="mt-0.5 text-[10px] opacity-80">{formatVoiceDuration(item.duration_ms)}</p>
        ) : null}
      </div>
    );
  }
  return (
    <img
      src={item.object_url}
      alt={imageAlt}
      class="mb-2 max-h-64 w-full rounded-lg object-contain"
      loading="lazy"
    />
  );
}

/**
 * UX-MSG-SEND-1：待发气泡被移除（发送成功 / 切换会话）时释放它持有的预览 blob URL。
 * 发送瞬间输入框会把预览 URL 的“所有权”交给消息记录里的待发气泡（不 revoke）。
 */
function revokePendingPreviewUrls(entries: readonly DmPendingOutbox[]): void {
  for (const entry of entries) {
    if (entry.imagePreviewUrl) URL.revokeObjectURL(entry.imagePreviewUrl);
    if (entry.voicePreviewUrl) URL.revokeObjectURL(entry.voicePreviewUrl);
  }
}

/** 发送成功后立刻上屏：按 message_id 合并，避免与随后 poll 重复。 */
function upsertDmMessage(
  prev: readonly DmPlaintextRecord[],
  record: DmPlaintextRecord,
): DmPlaintextRecord[] {
  const next = prev.filter((m) => m.message_id !== record.message_id);
  next.push(record);
  return next.sort((a, b) => a.created_at.localeCompare(b.created_at));
}

type MobilePane = 'list' | 'chat';

function SenderAvatar({
  handle,
  visible,
}: {
  readonly handle: string;
  readonly visible: boolean;
}) {
  if (!visible) {
    return <span class="w-9 shrink-0" aria-hidden="true" />;
  }
  const colors = senderAvatarColors(handle);
  return (
    <span
      class="mb-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-full border-[4px] text-[11px] font-bold tracking-tight text-white shadow-md ring-2 ring-white/80 dark:ring-zinc-800"
      style={{ backgroundColor: colors.primary, borderColor: colors.ring }}
      aria-hidden="true"
      title={`@${handle}`}
    >
      {senderLetter(handle)}
    </span>
  );
}

// 仅可见附件发起请求。离开会话后释放临时 URL，不覆盖先到的正文。
function DeferredDmMedia({ item, onReady }: {
  item: NonNullable<DmPlaintextRecord['deferredMedia']>;
  onReady: (id: string) => void;
}) {
  const anchor = useRef<HTMLDivElement>(null);
  const [attempt, retry] = useState(0);
  const [failed, setFailed] = useState(false);
  const [view, setView] = useState<DmMediaView | null>(null);
  useEffect(() => {
    const el = anchor.current;
    if (!el) return;
    let active = true;
    let url: string | undefined;
    const jwt = ownerJwt.value;
    const baseUrl = ownerBaseUrl.value;
    const observer = new IntersectionObserver(entries => {
      if (!entries.some(entry => entry.isIntersecting)) return;
      observer.disconnect();
      const kek = getDmKekMaterial();
      if (!jwt || !baseUrl || !kek) { setFailed(true); return; }
      const client = createWorkerAClient({ baseUrl, getJwt: () => jwt });
      void decryptDmMessageItem(item, kek, client, { cachePlaintext: false }).then(content => {
        const media = content.kind === 'chat' ? content.media?.[0] : undefined;
        if (!media?.object_url) { if (active) setFailed(true); return; }
        url = media.object_url;
        if (!active || ownerJwt.value !== jwt || ownerBaseUrl.value !== baseUrl) {
          URL.revokeObjectURL(url);
          return;
        }
        setView(media);
        onReady(item.message_id);
      }).catch(() => { if (active) setFailed(true); });
    });
    observer.observe(el);
    return () => { active = false; observer.disconnect(); if (url) URL.revokeObjectURL(url); };
  }, [item.message_id, attempt]);
  return <div ref={anchor}>
    {view ? <DmMediaBubble item={view} imageAlt={t('messagesImageAlt')} voiceAlt={t('messagesVoiceAlt')} />
      : failed ? <button type="button" class="underline" onClick={() => { setFailed(false); retry(attempt + 1); }}>{t('messagesMediaRetry')}</button>
      : <Loader2 class="animate-spin" size={16} aria-label={t('messagesLoading')} />}
  </div>;
}

function mergeHistory(previous: readonly DmPlaintextRecord[], incoming: readonly DmPlaintextRecord[]) {
  const rows = new Map(previous.map(row => [row.message_id, row]));
  for (const row of incoming) rows.set(row.message_id, row);
  return [...rows.values()].sort((a, b) => a.created_at.localeCompare(b.created_at) || a.message_id.localeCompare(b.message_id));
}

/** UX-MSG-3：私信页对齐群聊 — 单框中线、960 互斥、电报气泡/输入栏。 */
export function Messages() {
  // 首次加载凭证由 refreshOwnerCredentials 异步写入；订阅/轮询 effect 需跟随该信号重跑，否则硬刷新后 SSE 永远不连。
  const credentialsReady = ownerCredentialsReady.value;
  const [conversations, setConversations] = useState<readonly DmConversationSummary[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [messages, setMessages] = useState<readonly DmPlaintextRecord[]>([]);
  const [compose, setCompose] = useState('');
  const [pendingImage, setPendingImage] = useState<File | null>(null);
  const [pendingVoice, setPendingVoice] = useState<File | null>(null);
  const [pendingVoiceDurationMs, setPendingVoiceDurationMs] = useState<number | null>(null);
  const [pendingPreviewUrl, setPendingPreviewUrl] = useState<string | null>(null);
  const [recording, setRecording] = useState(false);
  const [peerHandle, setPeerHandle] = useState('');
  /** UX-MSG-LEFT-1：左栏「加好友」弹窗 */
  const [addFriendOpen, setAddFriendOpen] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
  const [deletingConversation, setDeletingConversation] = useState(false);
  const [meHandle, setMeHandle] = useState('');
  const [meWorkerB, setMeWorkerB] = useState('');
  const [mobilePane, setMobilePane] = useState<MobilePane>('list');
  /** M-RT-3：发送中 / 失败占位（不入 IDB）。 */
  const [pendingDm, setPendingDm] = useState<readonly DmPendingOutbox[]>([]);
  /** M-RT-3：分页游标（指向当前已显示消息中最早一条之前；null = 还没翻过头）。 */
  const [olderCursorDm, setOlderCursorDm] = useState<string | null>(null);
  const [hasMoreHistoryDm, setHasMoreHistoryDm] = useState(true);
  const [loadingOlderDm, setLoadingOlderDm] = useState(false);
  /** DM-RELIABILITY-B：历史分页游标异常的恢复提示；停止本轮自动加载，等待用户重试。 */
  const [historyIssue, setHistoryIssue] = useState<string | null>(null);
  const [loadingHistory, setLoadingHistory] = useState(false);
  /** DM-RELIABILITY-C：收发两侧回补进度；未完成时不能标为全部恢复。 */
  const [backfillState, setBackfillState] = useState<DmBackfillStateRecord>(() => emptyDmBackfillState());
  const [backfillIssue, setBackfillIssue] = useState<string | null>(null);
  const mountedRef = useRef(true);
  /** M-RT-3：用户不在底部时累积"新消息"计数。 */
  const [newDmCount, setNewDmCount] = useState(0);
  /** 最近一次收件箱同步中无法解密的未读消息数（旧身份/旧会话密钥） */
  const [failures, setFailures] = useState<readonly DmItemFailure[]>([]);
  const [readyMedia, setReadyMedia] = useState<ReadonlySet<string>>(new Set());
  const mediaReady = (id: string) => setReadyMedia(prev => new Set(prev).add(id));
  // 按消息合并，成功重试只清除本条异常，不把其他好友的错误带进当前会话。
  const updateFailures = useCallback((failed: readonly DmItemFailure[], ok: readonly { message_id: string }[]) => {
    setFailures(prev => {
      const map = new Map(prev.map(f => [f.messageId, f]));
      for (const f of failed) map.set(f.messageId, { ...map.get(f.messageId), ...f });
      for (const row of ok) map.delete(row.message_id);
      return [...map.values()].slice(-600);
    });
  }, []);
  const inboundDecryptFailureIdsRef = useRef<readonly string[]>([]);
  const [syncIssue, setSyncIssue] = useState<string | null>(null);
  const dismissedFailures = useRef(new Set<string>());
  const unreadIds = useRef(new Set<string>());
  const confirming = useRef(new Set<string>());
  /** D：防止连续点击重试/过期新发按钮时同一占位并发发起两次投递。 */
  const retryInFlightRef = useRef(new Set<string>());
  const handledSignals = useRef(new Set<string>());
  const polling = useRef(false);
  const readOwner = useRef({ baseUrl: '', jwt: '' });
  /** M-RT-3：滚动 / 视口哨兵。 */
  const chatScrollRef = useRef<HTMLDivElement | null>(null);
  const chatEndRef = useRef<HTMLDivElement | null>(null);
  const atBottomRef = useRef(true);
  /**
   * M-RT-3-FIX：上一轮消息列表的最后一条 id。
   * 只对「尾部真正追加」的收件消息计数 —— 轮询每轮都会整表重设 messages（数组引用必变），
   * 不能按「引用变了就 +1」计数，否则没有新消息也会每隔一轮涨一条。
   */
  const lastDmMessageIdRef = useRef<string | null>(null);
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const imageInputRef = useRef<HTMLInputElement>(null);
  const selectedIdRef = useRef<string | null>(null);
  /** 会话切换序号：异步历史/轮询返回时若序号已变化则丢弃，避免旧好友消息覆盖当前聊天。 */
  const dmSessionSeqRef = useRef(0);
  const meHandleRef = useRef('');
  const meWorkerBRef = useRef('');
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const voiceChunksRef = useRef<Blob[]>([]);
  const voiceStartedAtRef = useRef(0);
  const voiceMaxTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const voiceDiscardRef = useRef(false);
  const sseLiveRef = useRef(false);
  /** 出件箱回灌每个页面会话只做一次：之后本端发送会直接写本地明文。 */
  const outboxHydratedRef = useRef(false);
  /** UX-MSG-SEND-1：切换会话时按最新占位释放预览 URL（避免闭包拿到旧数组）。 */
  const pendingDmRef = useRef<readonly DmPendingOutbox[]>([]);
  const pendingPreviewUrlRef = useRef<string | null>(null);
  selectedIdRef.current = selectedId;
  pendingDmRef.current = pendingDm;
  pendingPreviewUrlRef.current = pendingPreviewUrl;

  useEffect(() => {
    initLanguage();
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    // 优先恢复当前会话内已保存的回补进度
    void getDmBackfillSnapshot().then((snapshot) => {
      if (mountedRef.current) setBackfillState(snapshot);
    });
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const reloadConversations = useCallback(async () => {
    const rows = await buildConversationSummaries();
    setConversations(rows);
  }, []);

  const configureRtcTransport = useCallback((): boolean => {
    const baseUrl = ownerBaseUrl.value;
    const jwt = ownerJwt.value;
    const kek = getDmKekMaterial();
    const handle = meHandleRef.current;
    const workerBUrl = meWorkerBRef.current;
    if (!baseUrl || !jwt || !kek || !handle || !workerBUrl) return false;
    const workerA = createWorkerAClient({ baseUrl, getJwt: () => jwt });
    // MSG-FIX-1：api 仅占位；投递在 sendDmCallSignal 内按对端 URL 建 client
    const localWorkerB = createWorkerBClient({
      baseUrl: resolvePublicWorkerBBaseUrlSync(workerBUrl),
      followerNodeUrl: workerBUrl,
      followerHandle: handle,
    });
    callSession.configure({
      meHandle: handle,
      getTurnCredentials: () => workerA.getRtcTurnCredentials(),
      transport: createDmCallSignalTransport({
        client: workerA,
        api: localWorkerB,
        senderHandle: handle,
        senderWorkerBUrl: workerBUrl,
        passwordHash: kek,
        resolvePeer: async (peerHandle) => {
          const peer = await resolveDmPeer(peerHandle, {
            client: workerA,
            meWorkerB: workerBUrl,
            meHandle: handle,
          });
          return {
            worker_b_url: peer.worker_b_url,
            dm_pubkey: peer.dm_pubkey,
          };
        },
      }),
    });
    return true;
  }, []);

  const pollInbox = useCallback(async () => {
    const baseUrl = ownerBaseUrl.value;
    const jwt = ownerJwt.value;
    const kek = getDmKekMaterial();
    if (!baseUrl || !jwt || !kek) return;
    const client = createWorkerAClient({ baseUrl, getJwt: () => jwt });
    const conversationId = selectedIdRef.current;
    const sessionSeq = dmSessionSeqRef.current;
    if (polling.current) return;
    polling.current = true;
    const isCurrentOwner = (): boolean =>
      mountedRef.current && ownerJwt.value === jwt && ownerBaseUrl.value === baseUrl;
    try {
      const prevOwner = readOwner.current;
      if (prevOwner.jwt !== jwt || prevOwner.baseUrl !== baseUrl) {
        // 换账号时丢弃上一账号的回补进度；同账号重新进入页面则沿用当前会话内进度。
        if (prevOwner.jwt && prevOwner.jwt !== jwt) {
          const reset = await resetDmBackfillProgress();
          if (!isCurrentOwner()) return;
          setBackfillState(reset);
          setBackfillIssue(null);
        }
        // 本页可能在重新登录后继续复用，未读、信令和提示按登录态清理。
        readOwner.current = { baseUrl, jwt };
        unreadIds.current = new Set();
        confirming.current = new Set();
        handledSignals.current = new Set();
        dismissedFailures.current = new Set();
        setFailures([]);
        outboxHydratedRef.current = false;
      }
      configureRtcTransport();
      // 先回灌本端发出的历史（换客户端/重新登录后本地明文已清空），再同步收件箱；
      // 发件箱首次失败不阻断收件同步，下一轮继续重试。
      if (!outboxHydratedRef.current) {
        try {
          const outboxSynced = await syncOutboxMessages(client, kek);
          if (!isCurrentOwner()) return;
          outboxHydratedRef.current = true;
          try {
            const seeded = await seedDmBackfillDirection('outbox', outboxSynced);
            if (isCurrentOwner()) setBackfillState(seeded);
          } catch {
            if (isCurrentOwner()) setBackfillIssue(t('messagesBackfillFailed'));
          }
        } catch {
          // 发件箱暂不可用：本轮仍继续收件箱
        }
      }
      if (!isCurrentOwner()) return;
      const synced = await syncInboxMessages(client, kek);
      if (!isCurrentOwner()) return;
      setSyncIssue(null);
      updateFailures(synced.failures, synced.items);
      for (const item of synced.items) {
        if (item.read_at) unreadIds.current.delete(item.message_id);
        else unreadIds.current.add(item.message_id);
      }
      try {
        const seeded = await seedDmBackfillDirection('inbox', synced);
        if (isCurrentOwner()) setBackfillState(seeded);
      } catch {
        if (isCurrentOwner()) setBackfillIssue(t('messagesBackfillFailed'));
      }
      // 确认失败时只重试确认，不重放已处理的信令。
      const consumed = [...synced.expiredSignalIds];
      for (const cs of synced.callSignals) {
        if (!isCurrentOwner()) return;
        if (!handledSignals.current.has(cs.message_id)) {
          await callSession.handleInboundSignal({
            messageId: cs.message_id, peerHandle: cs.peer_handle,
            direction: cs.direction, signal: cs.signal,
          });
          handledSignals.current.add(cs.message_id);
        }
        consumed.push(cs.message_id);
      }
      for (const id of consumed) {
        if (!isCurrentOwner()) return;
        try {
          await client.markDmMessageRead(id);
          handledSignals.current.delete(id);
        } catch { /* 下一轮继续确认 */ }
      }
      // C：页面可见时每轮收/发各补一页更早历史；隐藏时暂停，恢复可见后继续。
      if (document.visibilityState === 'visible' && isCurrentOwner()) {
        const round = await runDmBackfillRound(client, kek, { isCurrent: isCurrentOwner });
        if (!isCurrentOwner()) return;
        if (!round.busy && !round.cancelled) {
          setBackfillState(round.state);
          if (getDmBackfillPersistentError(round.state)) {
            setBackfillIssue(t('messagesBackfillFailed'));
          } else if (!round.errors.inbox && !round.errors.outbox) {
            setBackfillIssue(null);
          }
          for (const item of round.inboxItems) {
            if (item.read_at) unreadIds.current.delete(item.message_id);
            else unreadIds.current.add(item.message_id);
          }
          for (const id of round.inboxUndecryptableIds) unreadIds.current.add(id);
          // 回补页里的旧未读信令/过期邀请只补确认，不重复振铃。
          for (const id of round.inboxExpiredSignalIds) {
            if (!isCurrentOwner()) return;
            try {
              await client.markDmMessageRead(id);
              unreadIds.current.delete(id);
            } catch { /* 下轮继续确认 */ }
          }
        }
      }
      await reloadConversations();
      // 轮询期间用户可能已切换好友：只把结果写回「仍选中同一会话」的当前视图。
      if (
        conversationId &&
        selectedIdRef.current === conversationId &&
        dmSessionSeqRef.current === sessionSeq
      ) {
        const nextMessages = await listPlaintextsForConversation(conversationId);
        if (
          selectedIdRef.current === conversationId &&
          dmSessionSeqRef.current === sessionSeq
        ) {
          setMessages(prev => mergeHistory(prev, nextMessages));
        }
      }
      void refreshUnreadDmCount();
    } catch (err) {
      if (ownerJwt.value === jwt) setSyncIssue(err instanceof ApiError ? err.displayMessage : t('messagesLoadFailed'));
    } finally {
      polling.current = false;
    }
  }, [configureRtcTransport, reloadConversations]);

  /** 关闭仅隐藏本会话的提示，不代替用户确认已读。 */
  const dismissInboundDecryptWarning = () => {
    for (const id of inboundDecryptFailureIdsRef.current) dismissedFailures.current.add(id);
    setFailures(prev => prev.filter(f => !dismissedFailures.current.has(f.messageId)));
  };

  // 仅确认已解密、属于当前会话且确实进入可视区域的收件气泡。
  useEffect(() => {
    const jwt = ownerJwt.value;
    const baseUrl = ownerBaseUrl.value;
    const root = chatScrollRef.current;
    if (!jwt || !baseUrl || !selectedId || !root) return;
    const client = createWorkerAClient({ baseUrl, getJwt: () => jwt });
    const seq = dmSessionSeqRef.current;
    let active = true;
    const current = () => active && selectedIdRef.current === selectedId &&
      seq === dmSessionSeqRef.current && ownerJwt.value === jwt && ownerBaseUrl.value === baseUrl &&
      document.visibilityState === 'visible';
    const disconnect = observeUnreadBubbles(root, selectedId, current, unreadIds.current, confirming.current,
      async id => {
        await client.markDmMessageRead(id);
        if (ownerJwt.value === jwt && ownerBaseUrl.value === baseUrl) {
          unreadIds.current.delete(id);
          // C：已读成功后同步扣减会话摘要未读，避免列表角标等待很久才回落
          try {
            await markDmSummaryRead(selectedId, [id]);
          } catch {
            // 摘要写失败不阻断已读确认
          }
          void refreshUnreadDmCount();
          void reloadConversations();
        }
      });
    return () => { active = false; disconnect(); };
  }, [selectedId, messages, readyMedia, mobilePane, reloadConversations]);

  const startPollInterval = useCallback(() => {
    if (pollRef.current) clearInterval(pollRef.current);
    pollRef.current = null;
    if (document.visibilityState !== 'visible') return;
    const ms = sseLiveRef.current ? POLL_MS_WITH_SSE : POLL_MS;
    pollRef.current = setInterval(() => void pollInbox(), ms);
  }, [pollInbox]);

  useOwnerCredentials(() => {
    const baseUrl = ownerBaseUrl.value;
    const jwt = ownerJwt.value;
    if (!baseUrl || !jwt) {
      setError(t('registryCertifyLoginRequired'));
      setLoading(false);
      return;
    }
    if (!getDmKekMaterial()) {
      setError(t('messagesDmReloginRequired'));
      setLoading(false);
      return;
    }
    const client = createWorkerAClient({ baseUrl, getJwt: () => jwt });
    void (async () => {
      // UX-MSG-PERF：本地会话先出壳，收件箱同步放后台，避免点进消息先白屏等解密
      try {
        setConversations(await buildConversationSummaries());
      } catch {
        // IDB 不可用时仍继续走网络同步
      }
      setLoading(false);
      try {
        const me = await client.getMe();
        meHandleRef.current = me.handle;
        meWorkerBRef.current = me.worker_b_url ?? resolvePublicWorkerBBaseUrlSync();
        setMeHandle(meHandleRef.current);
        setMeWorkerB(meWorkerBRef.current);
        await pollInbox();
      } catch (err) {
        setError(err instanceof ApiError ? err.displayMessage : t('messagesLoadFailed'));
      }
    })();
  });

  useEffect(() => {
    const onVis = () => {
      if (document.visibilityState === 'hidden') {
        if (pollRef.current) clearInterval(pollRef.current);
        pollRef.current = null;
      } else {
        void pollInbox();
        startPollInterval();
      }
    };
    onVis();
    document.addEventListener('visibilitychange', onVis);
    return () => {
      document.removeEventListener('visibilitychange', onVis);
      if (pollRef.current) clearInterval(pollRef.current);
    };
  }, [pollInbox, startPollInterval]);

  // C：断线重连后重新扫描对账（发现离线/延迟投递的旧消息）
  useEffect(() => {
    const onOnline = () => {
      if (!ownerJwt.value) return;
      void (async () => {
        const reset = await resetDmBackfillProgress();
        if (!mountedRef.current) return;
        setBackfillState(reset);
        setBackfillIssue(null);
        outboxHydratedRef.current = false;
        await pollInbox();
      })();
    };
    window.addEventListener('online', onOnline);
    return () => window.removeEventListener('online', onOnline);
  }, [pollInbox]);

  // M-RT-1：可见时订 SSE；NEW(dm) 立刻 poll，少打空请求
  useEffect(() => {
    let sub: ReturnType<typeof subscribeMessagingEvents> | null = null;
    const start = () => {
      sub?.stop();
      sub = null;
      const baseUrl = ownerBaseUrl.value;
      if (!baseUrl || document.visibilityState !== 'visible') return;
      sub = subscribeMessagingEvents({
        baseUrl,
        getJwt: () => ownerJwt.value,
        onStatus: (live) => {
          sseLiveRef.current = live;
          startPollInterval();
        },
        onEvent: (ev) => {
          if (ev.type === 'NEW' && ev.scope === 'dm') {
            void pollInbox();
          }
        },
      });
    };
    const onVis = () => {
      if (document.visibilityState === 'hidden') {
        sub?.stop();
        sub = null;
        sseLiveRef.current = false;
        startPollInterval();
      } else {
        start();
      }
    };
    start();
    document.addEventListener('visibilitychange', onVis);
    return () => {
      document.removeEventListener('visibilitychange', onVis);
      sub?.stop();
      sseLiveRef.current = false;
    };
  }, [pollInbox, startPollInterval, credentialsReady]);

  /** M-RT-3：滚到聊天区底部；用户主动点击「跳到最新」时 smooth=true。 */
  function scrollDmToBottom(smooth = false): void {
    const end = chatEndRef.current;
    if (!end) return;
    try {
      end.scrollIntoView({ block: 'end', behavior: smooth ? 'smooth' : 'auto' });
    } catch {
      // 旧浏览器不支持 scrollIntoV options 时降级直接滚
      const el = chatScrollRef.current;
      if (el) el.scrollTop = el.scrollHeight;
    }
    atBottomRef.current = true;
  }

  /** M-RT-3：滚区滚动回调 — 决定新消息是否自动跟上来 + 是否触发顶部加载更早。 */
  function handleDmChatScroll(): void {
    const el = chatScrollRef.current;
    if (!el) return;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= DM_BOTTOM_THRESHOLD_PX;
    atBottomRef.current = nearBottom;
    if (nearBottom && newDmCount > 0) setNewDmCount(0);
    const nearTop = el.scrollTop <= DM_TOP_THRESHOLD_PX;
    if (nearTop && hasMoreHistoryDm && !loadingOlderDm) {
      void loadOlderDmHistory();
    }
  }

  /** M-RT-3：选中会话 → 拉首屏 + 记录"再往前一页"的 cursor。 */
  async function loadInitialDmHistory(conversationId: string, sessionSeq: number): Promise<void> {
    const baseUrl = ownerBaseUrl.value;
    const jwt = ownerJwt.value;
    const kek = getDmKekMaterial();
    if (!baseUrl || !jwt || !kek) return;
    setLoadingHistory(true);
    const isCurrent = (): boolean =>
      ownerJwt.value === jwt && ownerBaseUrl.value === baseUrl &&
      dmSessionSeqRef.current === sessionSeq && selectedIdRef.current === conversationId;
    try {
      const client = createWorkerAClient({ baseUrl, getJwt: () => jwt });
      // 复用 listPlaintextsForConversation 读当前标签会话缓存
      const local = await listPlaintextsForConversation(conversationId);
      if (!isCurrent()) return;
      setMessages(prev => mergeHistory(prev.filter(m => m.conversation_id === conversationId), local));
      // 新节点只查会话一页。仅回滚旧节点才需要逐页寻找目标会话。
      let cursor: string | null = null;
      let hasMore = true;
      let pageItems: Awaited<ReturnType<typeof loadOlderDmMessages>>['items'] = [];
      let nextCursor: string | null = null;
      const maxPages = 50;
      for (let pageNo = 0; pageNo < maxPages; pageNo += 1) {
        const page = await loadOlderDmMessages(client, kek, conversationId, cursor, isCurrent);
        // 快速切换好友时旧请求可能晚返回：序号/选中会话已变则丢弃，禁止覆盖当前聊天
        if (!isCurrent()) return;
        updateFailures(page.failures, page.items);
        // 按会话查到的页即使只有通话信令或失败项也不继续扫描。
        if (page.scoped || page.items.length > 0) {
          pageItems = page.items;
          nextCursor = page.nextCursor;
          hasMore = page.hasMore;
          break;
        }
        cursor = page.nextCursor;
        hasMore = page.hasMore;
        nextCursor = page.nextCursor;
        if (!hasMore) break;
        // 本地已有该会话正文时无需为首次打开继续扫更早全局页
        if (local.length > 0) break;
      }
      for (const item of pageItems) if (item.unread) unreadIds.current.add(item.message_id);
      setMessages(prev => mergeHistory(prev, pageItems));
      if (pageItems.length) void reloadConversations().catch(() => setBackfillIssue(t('messagesBackfillFailed')));
      setOlderCursorDm(nextCursor);
      setHasMoreHistoryDm(hasMore);
      setHistoryIssue(null);
      setNewDmCount(0);
      atBottomRef.current = true;
      requestAnimationFrame(() => { if (isCurrent()) scrollDmToBottom(false); });
    } catch (err) {
      if (!isCurrent()) return;
      setHistoryIssue(t(isDmHistoryCursorFailure(err) ? 'messagesHistoryPageError' : 'messagesLoadFailed'));
    } finally {
      if (isCurrent()) setLoadingHistory(false);
    }
  }

  /** M-RT-3：滚动到顶时按 cursor 取更早一页；保留滚动位置避免视觉跳变。 */
  async function loadOlderDmHistory(retryCursor?: string): Promise<void> {
    if (loadingHistory || loadingOlderDm || (!retryCursor && !hasMoreHistoryDm) || historyIssue) return;
    const baseUrl = ownerBaseUrl.value;
    const jwt = ownerJwt.value;
    const kek = getDmKekMaterial();
    const conversationId = selectedIdRef.current;
    if (!baseUrl || !jwt || !kek || !conversationId) return;
    const sessionSeq = dmSessionSeqRef.current;
    const isCurrent = (): boolean =>
      ownerJwt.value === jwt && ownerBaseUrl.value === baseUrl &&
      dmSessionSeqRef.current === sessionSeq && selectedIdRef.current === conversationId;
    const scrollEl = chatScrollRef.current;
    const prevScrollHeight = scrollEl?.scrollHeight ?? 0;
    const prevScrollTop = scrollEl?.scrollTop ?? 0;
    setLoadingOlderDm(true);
    try {
      const client = createWorkerAClient({ baseUrl, getJwt: () => jwt });
      const page = await loadOlderDmMessages(client, kek, conversationId, retryCursor ?? olderCursorDm, isCurrent);
      // 切换好友后旧会话的「更早历史」不得并入新会话
      if (!isCurrent()) return;
      for (const item of page.items) if (item.unread) unreadIds.current.add(item.message_id);
      updateFailures(page.failures, page.items);
      if (page.items.length > 0) {
        setMessages(prev => mergeHistory(prev, page.items));
      }
      // 重试旧页不倒退当前翻页位置。
      if (!retryCursor) {
        setOlderCursorDm(page.nextCursor);
        setHasMoreHistoryDm(page.hasMore);
      }
      setHistoryIssue(null);
      // 维持滚动位置：新内容在顶部，旧内容整体下移 → scrollTop += 新增量
      requestAnimationFrame(() => {
        if (!isCurrent()) return;
        const el = chatScrollRef.current;
        if (!el) return;
        const newScrollHeight = el.scrollHeight;
        const delta = newScrollHeight - prevScrollHeight;
        if (delta > 0) {
          el.scrollTop = prevScrollTop + delta;
        }
      });
    } catch (err) {
      if (dmSessionSeqRef.current !== sessionSeq) return;
      // 游标损坏/无进展：停止本轮并显示可恢复提示，由用户重试从首页重新同步
      if (isDmHistoryCursorFailure(err)) {
        setHistoryIssue(t('messagesHistoryPageError'));
      } else if (!isQuotaExceeded(err)) {
        setHistoryIssue(t('messagesLoadFailed'));
      }
    } finally {
      if (dmSessionSeqRef.current === sessionSeq) setLoadingOlderDm(false);
    }
  }

  /** DM-RELIABILITY-B：丢弃异常游标，从首页重新加载当前会话历史。 */
  async function retryDmHistory(): Promise<void> {
    const conversationId = selectedIdRef.current;
    if (!conversationId || loadingHistory || loadingOlderDm) return;
    setHistoryIssue(null);
    setOlderCursorDm(null);
    // 重新读取 D1 最新包裹并清掉本会话临时的 key 暂不可用提示；若失败仍在会由本次加载重新写回。
    invalidateDmWrappedKeysCache();
    setFailures(prev => prev.filter(f => !(f.conversationId === conversationId && f.reason === 'key')));
    await loadInitialDmHistory(conversationId, dmSessionSeqRef.current);
  }

  /** 旧历史页的“重新加载历史”：刷新包裹缓存并重试原游标，成功后清除对应 key 提示。 */
  async function retryConversationIssue(issue: DmItemFailure | undefined): Promise<void> {
    if (!issue) return;
    invalidateDmWrappedKeysCache();
    setFailures(prev => prev.filter(f => !(f.conversationId === issue.conversationId && f.reason === 'key')));
    if (issue.historyCursor) await loadOlderDmHistory(issue.historyCursor);
    else await retryDmHistory();
  }

  /** DM-RELIABILITY-C：重新扫描入口 — 丢弃游标从首页重走全部历史页，发现迟到旧消息并对账。 */
  async function rescanDmHistory(): Promise<void> {
    if (!ownerJwt.value) return;
    setBackfillIssue(null);
    const reset = await resetDmBackfillProgress();
    if (!mountedRef.current) return;
    setBackfillState(reset);
    outboxHydratedRef.current = false;
    await pollInbox();
  }

  /**
   * MSG-FIX-2 / D：失败重试 — 有效期内用原 ID/原信封；存档未确认时补存档同一信封；
   * 票据过期不自动重投，只有用户明确点「作为新消息发送」才新签。
   */
  async function handleRetryDmPending(tempId: string, asNew = false): Promise<void> {
    const entry = pendingDm.find((p) => p.tempId === tempId);
    if (!entry || entry.status === 'sending' || retryInFlightRef.current.has(tempId)) return;
    retryInFlightRef.current.add(tempId);
    setPendingDm((prev) =>
      prev.map((p) => (p.tempId === tempId ? { ...p, status: 'sending' } : p)),
    );
    setError(null);
    try {
      let record: DmPlaintextRecord;
      // UX-MSG-SEND-1：对端解析阶段就失败的占位 input 仍为空 → 重试时按 handle 重新解析
      const input = entry.input ?? (await buildSendInput(entry.peerHandle));
      if (entry.messageId && !asNew) {
        record = await retryDmOutbox({
          client: input.client,
          senderHandle: input.senderHandle,
          senderWorkerBUrl: input.senderWorkerBUrl,
          messageId: entry.messageId,
          envelope: entry.envelope,
          localRecord: entry.localRecord,
        });
      } else {
        // 占位尚未落库或用户明确选择新发（过期票据）→ 重新签发新消息
        // DM-10：优先用占位保留的原始 File；旧占位没有时再尝试从预览 URL 取回（CSP 可能拦截 blob: fetch）。
        const imageFile = entry.imageFile ?? (await fetchImageFileFromPreview(entry.imagePreviewUrl));
        record = await sendDmMessage({
          ...input,
          plaintext: entry.plaintext,
          imageFile,
          voiceFile: entry.voiceFile ?? undefined,
          voiceDurationMs: entry.voiceDurationMs ?? undefined,
        });
      }
      revokePendingPreviewUrls([entry]);
      setPendingDm((prev) => prev.filter((p) => p.tempId !== tempId));
      setMessages((prev) => upsertDmMessage(prev, record));
      if (record.local_cache_failed || record.status_sync_pending) {
        setError(t('messagesDeliveryLocalDegraded'));
      }
      await reloadConversations();
      void pollInbox();
      void refreshUnreadDmCount();
    } catch (err) {
      if (err instanceof DmArchiveFailedError) {
        setPendingDm((prev) =>
          prev.map((p) =>
            p.tempId === tempId
              ? {
                  ...p,
                  status: 'failed',
                  messageId: err.record.message_id,
                  conversationId: err.record.conversation_id,
                  envelope: err.envelope,
                  localRecord: err.record,
                }
              : p,
          ),
        );
        setError(err.message);
        return;
      }
      if (err instanceof DmTicketExpiredError) {
        setMessages((prev) => upsertDmMessage(prev, err.record));
        setPendingDm((prev) =>
          prev.map((p) =>
            p.tempId === tempId
              ? { ...p, status: 'expired', messageId: err.record.message_id }
              : p,
          ),
        );
        setError(err.message);
        return;
      }
      const failedRecord = err instanceof DmDeliveryFailedError ? err.record : null;
      const uncertain = err instanceof DmDeliveryFailedError && err.uncertain;
      setPendingDm((prev) =>
        prev.map((p) =>
          p.tempId === tempId
            ? {
                ...p,
                status: uncertain ? 'pending_check' : 'failed',
                messageId: failedRecord?.message_id ?? p.messageId,
              }
            : p,
        ),
      );
      if (failedRecord) setMessages((prev) => upsertDmMessage(prev, failedRecord));
      setError(
        err instanceof DmDeliveryFailedError || err instanceof ApiError
          ? err.message
          : err instanceof Error && err.message
            ? err.message
            : t('messagesSendFailed'),
      );
    } finally {
      retryInFlightRef.current.delete(tempId);
    }
  }

  // 新设备尚未发现老会话时，按发送端相同规则直接定位，避免等全局回补。
  useEffect(() => {
    if (selectedId || !peerHandle || !meHandle) return;
    let current = true;
    void deriveConversationId(meHandle, peerHandle).then(id => {
      if (current && !selectedIdRef.current) setSelectedId(id);
    }).catch(() => { if (current) setError(t('messagesLoadFailed')); });
    return () => { current = false; };
  }, [selectedId, peerHandle, meHandle]);

  useEffect(() => {
    // 每次切换会话递增序号：此前发出的历史/轮询请求返回时会被判定为过期并丢弃
    const sessionSeq = ++dmSessionSeqRef.current;
    if (!selectedId) {
      setLoadingHistory(false);
      revokeDmMediaObjectUrls(messages);
      setMessages([]);
      // 切换会话前先清掉上一次会话的 pending / 分页状态（同时释放待发气泡的预览 URL）
      setPendingDm((prev) => {
        revokePendingPreviewUrls(prev);
        return [];
      });
      setOlderCursorDm(null);
      setHasMoreHistoryDm(true);
      setLoadingOlderDm(false);
      setHistoryIssue(null);
      setNewDmCount(0);
      lastDmMessageIdRef.current = null;
      return;
    }
    // 先清空旧会话展示，避免新会话历史还没回来时在 B 标题下短暂/持续显示 A 的消息
    setReadyMedia(new Set());
    setMessages([]);
    setOlderCursorDm(null);
    setHasMoreHistoryDm(true);
    setLoadingOlderDm(false);
    setHistoryIssue(null);
    // 发送流程会把 selectedId 设为本条会话：保留该会话的待发占位，只清掉其它会话的
    setPendingDm((prev) => {
      const keep = prev.filter((p) => p.conversationId === selectedId);
      if (keep.length === prev.length) return prev;
      revokePendingPreviewUrls(prev.filter((p) => p.conversationId !== selectedId));
      return keep;
    });
    void loadInitialDmHistory(selectedId, sessionSeq);
    // M-RT-3-FIX：换会话时清掉上一会话的尾部锚点，避免把新会话历史误判成「新增」
    lastDmMessageIdRef.current = null;
    return () => {
      revokeDmMediaObjectUrls(messages);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedId]);

  /**
   * M-RT-3-FIX：messages / pendingDm 变化时，靠近底部就自动滚到底；不在底则按「尾部新增」累计条数。
   * 关键修法：
   * ① 轮询每轮都会整表重设 messages，必须按消息 id 判断「旧尾之后追加了几条」，
   *    否则引用一变就 +1，会凭空涨出「N 条新消息」；
   * ② 加载更早历史是往头部补，旧尾不变 → 不算新消息；
   * ③ 自己发出的消息（direction=outbox）与 pending 占位都不计入。
   */
  useEffect(() => {
    const prevLastId = lastDmMessageIdRef.current;
    lastDmMessageIdRef.current =
      messages.length > 0 ? messages[messages.length - 1].message_id : null;
    // 认不出旧尾（切换会话 / 整表替换）时一律不计数，避免把历史整页当成新消息
    const prevLastIndex = prevLastId
      ? messages.findIndex((m) => m.message_id === prevLastId)
      : -1;
    const appended = prevLastIndex >= 0 ? messages.slice(prevLastIndex + 1) : [];
    const inboundAdded = appended.filter((m) => m.direction === 'inbox').length;

    // UX-MOBILE-FEED-CHAT-1：输入获焦时跳过 scrollIntoView，避免手机键盘区闪烁
    const active = typeof document !== 'undefined' ? document.activeElement : null;
    const composing =
      active instanceof HTMLTextAreaElement || active instanceof HTMLInputElement;
    if (atBottomRef.current) {
      if (!composing && (appended.length > 0 || pendingDm.length > 0)) {
        requestAnimationFrame(() => scrollDmToBottom(false));
      }
      if (newDmCount > 0) setNewDmCount(0);
    } else if (inboundAdded > 0) {
      // 只累加真正新增的收件条数（一次轮询补多条也只涨真实条数）
      setNewDmCount((c) => c + inboundAdded);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [messages, pendingDm]);

  useEffect(() => {
    return () => {
      // UX-MSG-SEND-1：卸载时统一释放输入框预览与“正在发送”气泡持有的 blob URL。
      // 注意：不能监听 pendingPreviewUrl 变化自动 revoke —— 发送瞬间 URL 已转交给气泡。
      if (pendingPreviewUrlRef.current) URL.revokeObjectURL(pendingPreviewUrlRef.current);
      revokePendingPreviewUrls(pendingDmRef.current);
      if (voiceMaxTimerRef.current) clearTimeout(voiceMaxTimerRef.current);
      const rec = mediaRecorderRef.current;
      if (rec && rec.state !== 'inactive') {
        try {
          rec.stop();
        } catch {
          // 卸载时忽略
        }
      }
    };
  }, []);

  function clearPendingPreview(): void {
    if (pendingPreviewUrl) URL.revokeObjectURL(pendingPreviewUrl);
    setPendingPreviewUrl(null);
  }

  function clearPendingMedia(): void {
    clearPendingPreview();
    setPendingImage(null);
    setPendingVoice(null);
    setPendingVoiceDurationMs(null);
  }

  /**
   * UX-MSG-SEND-1：发送瞬间把待发媒体移交给消息记录里的「正在发送」气泡。
   * 只清输入框状态、不 revoke 预览 URL —— 否则气泡里的图片/语音会立刻失效。
   */
  function detachPendingMediaToPendingBubble(): void {
    setPendingPreviewUrl(null);
    setPendingImage(null);
    setPendingVoice(null);
    setPendingVoiceDurationMs(null);
  }

  function handlePickImage(file: File | null): void {
    if (!file) return;
    if (!file.type.startsWith('image/')) {
      setError(t('messagesImageTypeInvalid'));
      return;
    }
    if (file.size > MAX_DM_IMAGE_BYTES) {
      setError(t('messagesImageTooLarge'));
      return;
    }
    clearPendingMedia();
    setPendingImage(file);
    setPendingPreviewUrl(URL.createObjectURL(file));
    setError(null);
  }

  function stopVoiceRecording(discard = false): void {
    if (voiceMaxTimerRef.current) {
      clearTimeout(voiceMaxTimerRef.current);
      voiceMaxTimerRef.current = null;
    }
    voiceDiscardRef.current = discard;
    const rec = mediaRecorderRef.current;
    if (rec && rec.state === 'recording') {
      rec.stop();
    } else if (discard) {
      voiceDiscardRef.current = false;
    }
  }

  async function startVoiceRecording(): Promise<void> {
    if (recording) return;
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      setError(t('messagesVoiceUnsupported'));
      return;
    }
    clearPendingMedia();
    setError(null);
    voiceDiscardRef.current = false;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const mime = pickVoiceRecorderMime();
      const rec = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
      voiceChunksRef.current = [];
      voiceStartedAtRef.current = Date.now();
      rec.ondataavailable = (ev) => {
        if (ev.data.size > 0) voiceChunksRef.current.push(ev.data);
      };
      rec.onstop = () => {
        stream.getTracks().forEach((track) => track.stop());
        mediaRecorderRef.current = null;
        setRecording(false);
        if (voiceDiscardRef.current) {
          voiceDiscardRef.current = false;
          voiceChunksRef.current = [];
          return;
        }
        const type = rec.mimeType || 'audio/webm';
        const blob = new Blob(voiceChunksRef.current, { type });
        const durationMs = Math.min(
          Date.now() - voiceStartedAtRef.current,
          MAX_DM_VOICE_DURATION_MS,
        );
        if (blob.size === 0) return;
        if (blob.size > MAX_DM_VOICE_BYTES) {
          setError(t('messagesVoiceTooLarge'));
          return;
        }
        const ext = type.includes('ogg') ? 'ogg' : type.includes('mp4') ? 'm4a' : 'webm';
        const file = new File([blob], `voice.${ext}`, { type });
        setPendingVoice(file);
        setPendingVoiceDurationMs(durationMs);
        setPendingPreviewUrl(URL.createObjectURL(blob));
      };
      mediaRecorderRef.current = rec;
      rec.start(250);
      setRecording(true);
      voiceMaxTimerRef.current = setTimeout(() => {
        voiceMaxTimerRef.current = null;
        if (mediaRecorderRef.current === rec && rec.state === 'recording') {
          rec.stop();
        }
      }, MAX_DM_VOICE_DURATION_MS);
    } catch {
      setError(t('messagesVoiceMicDenied'));
      setRecording(false);
    }
  }

  function toggleVoiceRecording(): void {
    if (recording) {
      stopVoiceRecording();
      return;
    }
    void startVoiceRecording();
  }

  function ensureRtcTransport(): boolean {
    return configureRtcTransport();
  }

  async function startVoiceCall(): Promise<void> {
    const handle = peerHandle.trim().toLowerCase();
    if (!handle) return;
    if (!ensureRtcTransport()) {
      setError(t('messagesDmReloginRequired'));
      return;
    }
    setError(null);
    try {
      await callSession.startOutgoing(handle);
      void pollInbox();
    } catch (err) {
      // 通话失败由 RtcCallOverlay 统一展示（含麦克风权限引导），这里不再重复弹 toast。
      console.warn('[messages/call] start failed', describeRtcMediaError(err, t('rtcCallFailed')));
    }
  }

  /**
   * UX-MSG-LEFT-1：左栏点好友即开聊（类似微信）。
   * 有会话则选中；没有则 peerHandle + selectedId=null 进入可发首条的空聊。
   */
  function openChatWith(handle: string): void {
    const normalized = handle.trim().toLowerCase();
    if (!normalized) return;
    const existing = conversations.find((c) => c.peer_handle === normalized);
    setPeerHandle(normalized);
    setSelectedId(existing?.conversation_id ?? null);
    setMobilePane('chat');
    setCompose('');
    clearPendingMedia();
    if (recording) stopVoiceRecording(true);
    setError(null);
  }

  /**
   * MSG-FIX-1：按 handle 解析对端并组装发送所需输入；实际投递经本机 Worker A `/api/dm/deliver`
   * 服务端转发到对端 Worker B，浏览器不直连任何投递端点。
   * 从 handleSend 抽出：失败重试时若占位仍未回填 input，也能按 handle 重新解析。
   */
  async function buildSendInput(handle: string): Promise<SendDmInputLike> {
    const baseUrl = ownerBaseUrl.value;
    const jwt = ownerJwt.value;
    const kek = getDmKekMaterial();
    if (!baseUrl || !jwt || !kek) {
      throw new ApiError(401, null, t('messagesDmReloginRequired'));
    }
    const workerA = createWorkerAClient({ baseUrl, getJwt: () => jwt });
    // MSG-FIX-1：peer 走 follows/lookup/对端公开资料，禁止本机 /users/:handle 猜联邦目录
    const peer = await resolveDmPeer(handle, {
      client: workerA,
      meWorkerB,
      meHandle,
    });
    const deliverWorkerB = createWorkerBClient({
      baseUrl: resolvePublicWorkerBBaseUrlSync(peer.worker_b_url),
      followerNodeUrl: meWorkerB,
      followerHandle: meHandle,
    });
    return {
      client: workerA,
      api: deliverWorkerB,
      senderHandle: meHandle,
      senderWorkerBUrl: meWorkerB,
      recipientHandle: handle,
      recipientWorkerBUrl: peer.worker_b_url,
      recipientDmPubkey: peer.dm_pubkey,
      passwordHash: kek,
    };
  }

  /**
   * UX-MSG-SEND-1：点发送即上屏。
   *
   * 顺序：先把这条挂进 pendingDm（消息记录里显示「正在发送中」）→ 立即清空输入框
   * → 再解析对端并发信。输入框和发送按钮全程不显示「发送中」。
   */
  async function handleSend(): Promise<void> {
    const handle = peerHandle.trim().toLowerCase();
    const plaintext = compose;
    const imageFile = pendingImage;
    const voiceFile = pendingVoice;
    const voiceDurationMs = pendingVoiceDurationMs;
    const previewUrl = pendingPreviewUrl;
    if (!handle || (!plaintext.trim() && !imageFile && !voiceFile)) return;
    setError(null);

    // 本地会话 id 是纯本地哈希（不走网络）；先算出来挂在占位上供重试使用
    const conversationId = await deriveConversationId(meHandle, handle);
    const tempId = `temp-dm-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const sendingNow: DmPendingOutbox = {
      tempId,
      messageId: null,
      conversationId,
      peerHandle: handle,
      plaintext,
      createdAt: new Date().toISOString(),
      media: null,
      voiceFile,
      voiceDurationMs,
      voicePreviewUrl: voiceFile ? previewUrl : null,
      imageFile: imageFile ?? null,
      imagePreviewUrl: imageFile ? previewUrl : null,
      status: 'sending',
      input: null,
    };
    // 立即上屏 + 清空输入框；预览 blob URL 所有权转交给待发气泡（此处不 revoke）
    setPendingDm((prev) => [...prev, sendingNow]);
    setCompose('');
    detachPendingMediaToPendingBubble();
    // 新会话首次发送时移动端直接切到聊天区
    setMobilePane('chat');

    try {
      const sendInput = await buildSendInput(handle);
      // 解析成功回填 input：失败重试走同信封（retryDmOutbox），不重新签发
      setPendingDm((prev) =>
        prev.map((p) => (p.tempId === tempId ? { ...p, input: sendInput } : p)),
      );
      const record = await sendDmMessage({
        ...sendInput,
        plaintext,
        imageFile: imageFile ?? undefined,
        voiceFile: voiceFile ?? undefined,
        voiceDurationMs: voiceDurationMs ?? undefined,
      });
      // M-RT-0a：先本地上屏再立刻拉一次 inbox，不等下一轮 1s poll
      selectedIdRef.current = record.conversation_id;
      setSelectedId(record.conversation_id);
      setMobilePane('chat');
      setMessages((prev) => upsertDmMessage(prev, record));
      revokePendingPreviewUrls([sendingNow]);
      setPendingDm((prev) => prev.filter((p) => p.tempId !== tempId));
      if (record.local_cache_failed || record.status_sync_pending) {
        setError(t('messagesDeliveryLocalDegraded'));
      }
      await reloadConversations();
      void pollInbox();
      void refreshUnreadDmCount();
    } catch (err) {
      // D：存档未确认：保留原已签名信封，不投递、不新签；重试先补存档。
      if (err instanceof DmArchiveFailedError) {
        const { record, envelope } = err;
        selectedIdRef.current = record.conversation_id;
        setSelectedId(record.conversation_id);
        setMobilePane('chat');
        setPendingDm((prev) =>
          prev.map((p) =>
            p.tempId === tempId
              ? {
                  ...p,
                  status: 'failed',
                  messageId: record.message_id,
                  conversationId: record.conversation_id,
                  envelope,
                  localRecord: record,
                }
              : p,
          ),
        );
        setError(err.message);
      } else if (err instanceof DmDeliveryFailedError) {
        const { record, uncertain } = err;
        selectedIdRef.current = record.conversation_id;
        setSelectedId(record.conversation_id);
        setMobilePane('chat');
        setMessages((prev) => upsertDmMessage(prev, record));
        // 只匹配本轮 tempId，避免并发多条 sending 被同一 message_id 污染
        setPendingDm((prev) =>
          prev.map((p) =>
            p.tempId === tempId
              ? {
                  ...p,
                  status: uncertain ? 'pending_check' : 'failed',
                  messageId: record.message_id,
                  conversationId: record.conversation_id,
                }
              : p,
          ),
        );
        setError(err.message);
        await reloadConversations();
      } else {
        setPendingDm((prev) =>
          prev.map((p) => (p.tempId === tempId ? { ...p, status: 'failed' } : p)),
        );
        setError(
          err instanceof ApiError
            ? err.displayMessage
            : err instanceof Error && err.message
              ? err.message
              : t('messagesSendFailed'),
        );
      }
    }
  }

  async function confirmDeleteConversation(): Promise<void> {
    if (!selectedId) return;
    const baseUrl = ownerBaseUrl.value;
    const jwt = ownerJwt.value;
    if (!baseUrl || !jwt) return;
    setDeletingConversation(true);
    const client = createWorkerAClient({ baseUrl, getJwt: () => jwt });
    try {
      await client.deleteDmConversation(selectedId);
      await deleteLocalConversation(selectedId);
      setSelectedId(null);
      setPeerHandle('');
      setMobilePane('list');
      setDeleteConfirmOpen(false);
      await reloadConversations();
    } catch (err) {
      setError(err instanceof ApiError ? err.displayMessage : t('messagesDeleteFailed'));
    } finally {
      setDeletingConversation(false);
    }
  }

  if (!credentialsReady) {
    return <p class="text-sm text-zinc-500">{t('commonCheckingLogin')}</p>;
  }
  if (loading) {
    return <p class="text-sm text-zinc-500">{t('messagesLoading')}</p>;
  }

  const selected = conversations.find((c) => c.conversation_id === selectedId);
  const activePeer = (selected?.peer_handle || peerHandle).trim();
  const chatReady = Boolean(activePeer);
  // 移动端左栏（好友列表）与右侧聊天互斥显示
  const showListOnMobile = mobilePane === 'list';
  const showChatOnMobile = mobilePane === 'chat';
  const meDisplay = meHandle.trim() || 'me';
  const meAvatarColors = senderAvatarColors(meDisplay);
  const canSend = Boolean(compose.trim() || pendingImage || pendingVoice);
  /**
   * UX-MSG-SEND-1：投递失败时本机已把消息写进 IDB，poll 会把它带回来；
   * 同一 message_id 的“发送失败”占位已经在上屏显示 → 历史区过滤掉真身，避免一条消息出现两个气泡。
   */
  const pendingMessageIds = new Set(
    pendingDm.map((p) => p.messageId).filter((id): id is string => Boolean(id)),
  );
  const currentFailures = failures.filter(f => f.conversationId === selectedId && !dismissedFailures.current.has(f.messageId));
  inboundDecryptFailureIdsRef.current = currentFailures.filter(f => f.reason === 'decrypt').map(f => f.messageId);
  const inboundDecryptFailures = inboundDecryptFailureIdsRef.current.length;
  const issue = currentFailures.find(f => f.reason !== 'decrypt');
  const reason = issue?.reason;
  const conversationIssue = reason === 'storage' ? t('localStorageQuotaExceeded')
    : reason === 'identity' ? t('messagesDmReloginRequired')
    : reason === 'key' ? t('messagesDmKeyUnavailable')
    : reason ? t('messagesDmProcessingFailed') : null;
  const renderMessages = messages.filter(m => m.conversation_id === selectedId && !pendingMessageIds.has(m.message_id));

  return (
    <div class="flex h-full min-h-0 w-full flex-col bg-gradient-to-br from-zinc-100/90 via-slate-100/70 to-sky-50/40 dark:from-zinc-950 dark:to-zinc-950">
      <RtcCallOverlay />
      {(isDmLegacyIdentityPending() || syncIssue || error) && (
        <div class="mx-3 mt-3 space-y-2 md:mx-4">
          {isDmLegacyIdentityPending() && (
            <p
              class="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-100"
              role="status"
            >
              {t('messagesLegacyIdentityWarning')}
            </p>
          )}
          {syncIssue && <p role="status">{syncIssue}</p>}
          {error && <p class="text-sm text-rose-800 dark:text-rose-200" role="alert">{error}</p>}
        </div>
      )}
      {(conversationIssue || inboundDecryptFailures > 0) && (
        <div class={`mx-3 mt-3 space-y-2 ${showListOnMobile ? 'hidden min-[960px]:block' : ''}`}>
          {conversationIssue && <p role="status" data-dm-issue={reason} class="text-sm">{conversationIssue}{' '}
            <button type="button" class="underline" onClick={() => void retryConversationIssue(issue)}>{t('messagesHistoryRetry')}</button>
          </p>}
          {inboundDecryptFailures > 0 && (
            <div
              class="flex items-start gap-2 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-100"
              role="status"
            >
              <p class="min-w-0 flex-1">
                {t('messagesInboundDecryptWarning', undefined, { count: inboundDecryptFailures })}
              </p>
              <button
                type="button"
                class="shrink-0 rounded-md p-1 text-amber-700 transition-colors hover:bg-amber-100 disabled:cursor-not-allowed disabled:opacity-50 dark:text-amber-200 dark:hover:bg-amber-900/50"
                aria-label={t('messagesInboundDecryptDismiss')}
                title={t('messagesInboundDecryptDismiss')}
                data-testid="messages-inbound-decrypt-dismiss"
                onClick={() => void dismissInboundDecryptWarning()}
              >
                <X size={16} strokeWidth={2.5} aria-hidden="true" />
              </button>
            </div>
          )}
        </div>
      )}

      <div class="flex min-h-0 flex-1 bg-gradient-to-br from-zinc-100/90 via-slate-100/70 to-sky-50/50 px-4 py-3 dark:from-zinc-950 dark:via-zinc-950 dark:to-zinc-900 sm:px-6">
        <div class="flex min-h-0 w-full flex-1 overflow-hidden rounded-2xl border border-zinc-300/80 bg-white/95 shadow-xl shadow-zinc-900/5 ring-1 ring-white/60 dark:border-zinc-600 dark:bg-zinc-900 dark:shadow-black/40 dark:ring-zinc-800">
          {/* 左栏：好友列表 + 加好友（UX-MSG-LEFT-1：取消聊天/通讯录 Tab，类似微信） */}
          <div
            class={`min-h-0 w-full shrink-0 min-[960px]:w-[170px] min-[960px]:border-r min-[960px]:border-zinc-200 dark:min-[960px]:border-zinc-700 ${
              showChatOnMobile ? 'hidden min-[960px]:flex' : 'flex'
            }`}
          >
            <section class="flex h-full min-h-0 w-full flex-col overflow-hidden bg-gradient-to-b from-slate-50 to-white dark:from-zinc-900 dark:to-zinc-950">
              <div class="border-b border-zinc-200/80 px-2 py-2 dark:border-zinc-700">
                <div class="mb-1.5 flex items-center justify-between gap-1.5 px-0.5">
                  <h1 class="text-sm font-bold text-zinc-950 dark:text-white">{t('navMessages')}</h1>
                  {/* C：保留手动重新扫描入口，发现延迟到达或旧的离线消息 */}
                  <button
                    type="button"
                    class="rounded-md p-1 text-zinc-500 hover:bg-zinc-100 hover:text-zinc-800 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
                    title={t('messagesRescanHistory')}
                    aria-label={t('messagesRescanHistory')}
                    data-testid="messages-rescan-history"
                    onClick={() => void rescanDmHistory()}
                  >
                    <RefreshCw size={14} aria-hidden="true" />
                  </button>
                </div>
                {(!isDmBackfillComplete(backfillState) || backfillIssue) && (
                  <p
                    class={`mb-1.5 rounded-lg px-2 py-1 text-[10px] leading-snug ${
                      backfillIssue
                        ? 'bg-amber-50 text-amber-800 dark:bg-amber-950/40 dark:text-amber-200'
                        : 'text-zinc-500 dark:text-zinc-400'
                    }`}
                    role="status"
                    data-testid="messages-backfill-status"
                    data-backfill-complete={String(isDmBackfillComplete(backfillState))}
                  >
                    {backfillIssue ?? t('messagesRecoveringHistory')}
                  </p>
                )}
                {/* UX-MSG-LEFT-1：加好友入口（左栏只有「好友」与「加好友」，其它按钮一律不要） */}
                <button
                  type="button"
                  class="relative flex w-full items-center justify-center gap-1.5 rounded-xl border border-zinc-200 bg-white px-2 py-1.5 text-[13px] font-semibold text-zinc-900 shadow-sm transition hover:bg-zinc-50 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-50 dark:hover:bg-zinc-800"
                  onClick={() => setAddFriendOpen(true)}
                  data-testid="messages-add-friend"
                >
                  <UserPlus size={16} aria-hidden="true" />
                  {t('addFriend')}
                  {/* 入站待处理请求数（有多少人在等我回应） */}
                  {unreadFriendRequestCount.value > 0 && (
                    <span
                      class="absolute -right-1 -top-1 min-w-[1rem] rounded-full bg-rose-500 px-1 text-center text-[9px] font-bold leading-3.5 text-white"
                      data-testid="messages-contacts-unread-badge"
                      aria-label={t('friendPendingCount', undefined, {
                        count: unreadFriendRequestCount.value,
                      })}
                    >
                      {unreadFriendRequestCount.value > 99 ? '99+' : unreadFriendRequestCount.value}
                    </span>
                  )}
                </button>
              </div>

              <div class="min-h-0 flex-1 overflow-hidden">
                <Contacts
                  onOpenChat={openChatWith}
                  selectedHandle={activePeer}
                  conversations={conversations}
                  onConversationDeleted={(conversationId) => {
                    // 删掉当前打开的会话时回到左栏；随后刷新会话摘要（未读/预览）
                    if (selectedId === conversationId) {
                      setSelectedId(null);
                      setPeerHandle('');
                      setMobilePane('list');
                    }
                    void reloadConversations();
                  }}
                />
              </div>
            </section>
          </div>

          {/* 右侧聊天 */}
          <div
            class={`min-h-0 min-w-0 flex-1 ${
              showListOnMobile ? 'hidden min-[960px]:flex' : 'flex'
            }`}
          >
            {!chatReady ? (
              <section class="hidden h-full min-w-0 flex-1 flex-col overflow-hidden bg-gradient-to-b from-white to-zinc-50 dark:bg-zinc-900 min-[960px]:flex">
                <header class="border-b border-zinc-200/80 bg-white/90 px-4 py-3 backdrop-blur-sm dark:border-zinc-700 dark:bg-zinc-900/90">
                  <p class="text-sm font-medium text-zinc-700 dark:text-zinc-200">
                    {t('messagesSelectOrEnterHandle')}
                  </p>
                </header>
                <div class="flex flex-1 items-center justify-center bg-gradient-to-br from-[#e8f5ec] via-[#eef6f1] to-[#e4eef8] p-6 text-sm text-zinc-500 dark:from-zinc-900 dark:to-zinc-950 dark:text-zinc-400">
                  <p class="text-center">{t('messagesSelectOrEnterHandle')}</p>
                </div>
              </section>
            ) : (
              <section class="relative flex h-full min-w-0 flex-1 flex-col overflow-hidden bg-gradient-to-b from-white to-zinc-50 dark:bg-zinc-900">
                <header class="flex items-center gap-2 border-b border-zinc-200/80 bg-white/90 px-4 py-3 backdrop-blur-sm dark:border-zinc-700 dark:bg-zinc-900/90">
                  <button
                    type="button"
                    class="rounded-lg p-1 hover:bg-zinc-100 min-[960px]:hidden dark:hover:bg-zinc-800"
                    aria-label={t('messagesBackToList')}
                    onClick={() => setMobilePane('list')}
                  >
                    <ChevronLeft size={20} aria-hidden="true" />
                  </button>
                  <div class="min-w-0 flex-1">
                    <h2 class="truncate text-base font-semibold text-zinc-900 dark:text-zinc-50">
                      @{activePeer}
                    </h2>
                    {!selected && !loadingHistory && !historyIssue && !conversationIssue && !inboundDecryptFailures && (
                      <p class="truncate text-xs text-zinc-500 dark:text-zinc-400">
                        {t('messagesNewChatReady')}
                      </p>
                    )}
                  </div>
                  {activePeer ? (
                    <button
                      type="button"
                      class="rounded-full p-2 text-emerald-700 hover:bg-emerald-50 disabled:opacity-40 dark:text-emerald-400 dark:hover:bg-emerald-950/40"
                      title={t('rtcStartCall')}
                      aria-label={t('rtcStartCall')}
                      disabled={recording}
                      onClick={() => void startVoiceCall()}
                    >
                      <Phone size={20} aria-hidden="true" />
                    </button>
                  ) : null}
                  {/* 删除会话收进聊天头部（左栏不再放大红按钮，保持微信式简洁） */}
                  {selectedId ? (
                    <button
                      type="button"
                      class="rounded-full p-2 text-rose-600 hover:bg-rose-50 dark:text-rose-400 dark:hover:bg-rose-950/40"
                      title={t('messagesDeleteConversation')}
                      aria-label={t('messagesDeleteConversation')}
                      onClick={() => setDeleteConfirmOpen(true)}
                      data-testid="messages-delete-conversation"
                    >
                      <Trash2 size={18} aria-hidden="true" />
                    </button>
                  ) : null}
                </header>

                <div
                  ref={chatScrollRef}
                  onScroll={handleDmChatScroll}
                  class="relative min-h-0 flex-1 space-y-2 overflow-y-auto bg-gradient-to-br from-[#e8f5ec] via-[#eef6f1] to-[#e4eef8] p-3 dark:from-zinc-900 dark:via-zinc-900/90 dark:to-zinc-950 md:p-4"
                >
                  {/* DM-RELIABILITY-B：分页游标异常时停止自动加载，提供可恢复重试入口 */}
                  {selectedId && historyIssue && (
                    <div class="flex flex-col items-center gap-1 pb-2 text-center" role="alert">
                      <p class="text-xs text-rose-600 dark:text-rose-400">{historyIssue}</p>
                      <button
                        type="button"
                        class="rounded-full border border-rose-300 bg-white/80 px-3 py-1 text-xs font-medium text-rose-700 hover:bg-white dark:border-rose-700 dark:bg-zinc-900/70 dark:text-rose-300 dark:hover:bg-zinc-900"
                        onClick={() => void retryDmHistory()}
                      >
                        {t('messagesHistoryRetry')}
                      </button>
                    </div>
                  )}
                  {/* M-RT-3：顶部加载更早按钮 — 滚到顶时自动触发；显式按钮给键盘 / 触屏备用 */}
                  {selectedId && !loadingHistory && !historyIssue && (hasMoreHistoryDm || loadingOlderDm) && (
                    <div class="flex justify-center pb-2">
                      <button
                        type="button"
                        class="rounded-full border border-zinc-300 bg-white/80 px-3 py-1 text-xs text-zinc-600 hover:bg-white disabled:cursor-not-allowed disabled:opacity-50 dark:border-zinc-600 dark:bg-zinc-900/70 dark:text-zinc-300 dark:hover:bg-zinc-900"
                        disabled={loadingOlderDm}
                        onClick={() => void loadOlderDmHistory()}
                      >
                        {loadingOlderDm ? t('messagesLoadingOlder') : t('messagesLoadOlder')}
                      </button>
                    </div>
                  )}
                  {loadingHistory && !renderMessages.length && !pendingDm.length ? (
                    <p role="status" class="py-4 text-center text-sm text-zinc-500">{t('messagesLoading')}</p>
                  ) : !renderMessages.length && !pendingDm.length && (historyIssue || conversationIssue || inboundDecryptFailures) ? null
                    : !selected && !renderMessages.length && pendingDm.length === 0 ? (
                    <div class="flex h-full min-h-[12rem] flex-col items-center justify-center gap-2 text-center">
                      {/* 中文注释：UX-AUDIT-7 — 空态图标/虚框提对比（zinc-300/600 → 400/500） */}
                      <MessageSquare size={36} class="text-zinc-400 dark:text-zinc-500" aria-hidden="true" />
                      <p class="rounded-xl border-2 border-dashed border-zinc-400/80 bg-white/80 px-4 py-3 text-sm text-zinc-500 dark:border-zinc-500/80 dark:bg-zinc-900 dark:text-zinc-400">
                        {t('messagesNewChatReady')}
                      </p>
                    </div>
                  ) : renderMessages.length === 0 && pendingDm.length === 0 ? (
                    <div class="flex h-full min-h-[12rem] flex-col items-center justify-center gap-2 text-center">
                      <MessageSquare size={36} class="text-zinc-400 dark:text-zinc-500" aria-hidden="true" />
                      <p class="rounded-xl border-2 border-dashed border-zinc-400/80 bg-white/80 px-4 py-3 text-sm text-zinc-500 dark:border-zinc-500/80 dark:bg-zinc-900 dark:text-zinc-400">
                        {t('messagesNoMessages')}
                      </p>
                    </div>
                  ) : (
                    <>
                      {renderMessages.map((m, index) => {
                        const mine = m.direction === 'outbox';
                        const handle = mine ? meDisplay : activePeer;
                        const prev = index > 0 ? renderMessages[index - 1] : null;
                        const prevSame =
                          prev != null &&
                          (prev.direction === 'outbox') === mine;
                        const showAvatar = !prevSame;

                        if (mine) {
                          return (
                            <div
                              key={m.message_id}
                            class={`flex items-end justify-end gap-2 ${showAvatar ? 'mt-1' : ''}`}
                          >
                            <div class="hailuo-chat-bubble hailuo-chat-bubble-out">
                              {m.deferredMedia && <DeferredDmMedia item={m.deferredMedia} onReady={mediaReady} />}
                              {m.media?.map((item) => (
                                <DmMediaBubble
                                  key={item.media_id}
                                  item={item}
                                  imageAlt={t('messagesImageAlt')}
                                  voiceAlt={t('messagesVoiceAlt')}
                                />
                              ))}
                              {m.plaintext && (
                                <p class="whitespace-pre-wrap break-words">{m.plaintext}</p>
                              )}
                              <p class="mt-1 text-right text-[10px] text-sky-100">
                                {formatRelativeTime(m.created_at)}
                              </p>
                              {m.delivery_status === 'pending' && (
                                <p class="mt-0.5 text-right text-[10px] text-amber-100" data-delivery-status="pending">
                                  {t('messagesPendingCheck')}
                                </p>
                              )}
                              {m.delivery_status === 'failed' && (
                                <p class="mt-0.5 text-right text-[10px] text-rose-100" data-delivery-status="failed">
                                  {t('messagesDeliveryFailedShort')}
                                </p>
                              )}
                            </div>
                            <SenderAvatar handle={handle} visible={showAvatar} />
                          </div>
                        );
                      }

                      return (
                        <div
                          key={m.message_id}
                          data-inbound-id={!m.deferredMedia || m.plaintext || readyMedia.has(m.message_id) ? m.message_id : undefined}
                          data-conversation={m.conversation_id}
                          class={`flex items-end gap-2 ${showAvatar ? 'mt-1' : ''}`}
                        >
                          <SenderAvatar handle={handle} visible={showAvatar} />
                          <div class="hailuo-chat-bubble hailuo-chat-bubble-in">
                            {m.deferredMedia && <DeferredDmMedia item={m.deferredMedia} onReady={mediaReady} />}
                            {m.media?.map((item) => (
                              <DmMediaBubble
                                key={item.media_id}
                                item={item}
                                imageAlt={t('messagesImageAlt')}
                                voiceAlt={t('messagesVoiceAlt')}
                              />
                            ))}
                            {m.plaintext && (
                              <p class="whitespace-pre-wrap break-words">{m.plaintext}</p>
                            )}
                            <p class="mt-1 text-right text-[10px] text-zinc-500 dark:text-zinc-400">
                              {formatRelativeTime(m.created_at)}
                            </p>
                          </div>
                        </div>
                      );
                      })}
                      {/* M-RT-3 / D：pendingDm 临时占位（发送中 / 失败重试 / 待核对 / 票据过期） */}
                      {pendingDm.map((p) => {
                        const pFailed = p.status === 'failed';
                        const pWarn = p.status === 'pending_check' || p.status === 'expired';
                        const pSending = p.status === 'sending';
                        const statusText =
                          p.status === 'failed'
                            ? t('messagesRetryFailed')
                            : p.status === 'pending_check'
                              ? t('messagesPendingCheck')
                              : p.status === 'expired'
                                ? t('messagesTicketExpiredShort')
                                : t('messagesSendingInChat');
                        return (
                        <div
                          key={p.tempId}
                          class={`mt-1 flex items-end justify-end gap-2 ${
                            pSending ? 'opacity-70' : 'opacity-100'
                          }`}
                        >
                          <div
                            class={`hailuo-chat-bubble rounded-br-md border ${
                              pFailed
                                ? 'border-rose-400 bg-rose-50 text-rose-900 dark:border-rose-700 dark:bg-rose-950/50 dark:text-rose-100'
                                : pWarn
                                  ? 'border-amber-400 bg-amber-50 text-amber-900 dark:border-amber-700 dark:bg-amber-950/50 dark:text-amber-100'
                                  : 'border-sky-300 bg-sky-100 text-sky-900 dark:border-sky-700 dark:bg-sky-950/40 dark:text-sky-100'
                            }`}
                          >
                            {p.imagePreviewUrl && (
                              <img
                                src={p.imagePreviewUrl}
                                alt={t('messagesImagePendingAlt')}
                                class="mb-2 max-h-64 rounded-lg object-contain"
                              />
                            )}
                            {p.voicePreviewUrl && (
                              <div class="mb-2">
                                <audio
                                  controls
                                  preload="metadata"
                                  src={p.voicePreviewUrl}
                                  class="w-full max-w-xs"
                                  aria-label={t('messagesVoicePendingAlt')}
                                />
                                <p class="mt-0.5 text-[10px] opacity-80">
                                  {formatVoiceDuration(p.voiceDurationMs ?? undefined)}
                                </p>
                              </div>
                            )}
                            {p.plaintext && (
                              <p class="whitespace-pre-wrap break-words">{p.plaintext}</p>
                            )}
                            <p
                              class={`mt-1 inline-flex items-center justify-end gap-1 text-right text-[10px] ${
                                pFailed
                                  ? 'text-rose-700 dark:text-rose-300'
                                  : pWarn
                                    ? 'text-amber-800 dark:text-amber-200'
                                    : 'text-sky-700 dark:text-sky-300'
                              }`}
                            >
                              {pSending ? (
                                <Loader2 size={10} class="animate-spin" aria-hidden="true" />
                              ) : (
                                <AlertCircle size={10} aria-hidden="true" />
                              )}
                              <span data-pending-status={p.status}>{statusText}</span>
                            </p>
                            {pFailed && (
                              <button
                                type="button"
                                class="mt-1 inline-flex items-center gap-1 rounded-full bg-rose-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-rose-700"
                                aria-label={t('messagesRetryAria')}
                                onClick={() => void handleRetryDmPending(p.tempId)}
                              >
                                {t('messagesRetry')}
                              </button>
                            )}
                            {p.status === 'expired' && (
                              <button
                                type="button"
                                class="mt-1 inline-flex items-center gap-1 rounded-full bg-amber-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-amber-700"
                                onClick={() => void handleRetryDmPending(p.tempId, true)}
                              >
                                {t('messagesResendAsNew')}
                              </button>
                            )}
                          </div>
                          <SenderAvatar handle={meDisplay} visible={true} />
                        </div>
                        );
                      })}
                      <div ref={chatEndRef} aria-hidden="true" />
                    </>
                  )}
                </div>

                {/* M-RT-3：用户不在底部时显示"新消息"浮钮（点击滚到底） */}
                {!atBottomRef.current && newDmCount > 0 && (
                  <button
                    type="button"
                    class="absolute bottom-32 left-1/2 z-10 -translate-x-1/2 rounded-full bg-gradient-to-br from-sky-500 to-sky-600 px-3 py-1.5 text-xs font-semibold text-white shadow-md shadow-sky-500/30 hover:from-sky-600 hover:to-sky-700"
                    onClick={() => scrollDmToBottom(true)}
                  >
                    {t('messagesNewCount', undefined, { count: newDmCount })} ↓
                  </button>
                )}

                {pendingPreviewUrl && (pendingImage || pendingVoice) && (
                  <div
                    class="mb-1.5 border-t border-zinc-200 bg-white px-3 pt-3 pb-2 dark:border-zinc-700 dark:bg-zinc-900"
                    data-ux-audit="11-preview-gap"
                  >
                    <div class="relative inline-block max-w-full">
                      {pendingImage ? (
                        <img
                          src={pendingPreviewUrl}
                          alt={t('messagesImagePendingAlt')}
                          class="max-h-32 rounded-lg border border-zinc-200 dark:border-zinc-700"
                        />
                      ) : (
                        <div class="flex items-center gap-3 rounded-lg border border-zinc-200 px-3 py-2 dark:border-zinc-700">
                          <audio
                            controls
                            preload="metadata"
                            src={pendingPreviewUrl}
                            class="max-w-xs"
                            aria-label={t('messagesVoicePendingAlt')}
                          />
                          <span class="text-xs text-zinc-500">
                            {formatVoiceDuration(pendingVoiceDurationMs ?? undefined)}
                          </span>
                        </div>
                      )}
                      <button
                        type="button"
                        class="absolute -right-2 -top-2 rounded-full bg-zinc-800 px-2 py-0.5 text-xs text-white"
                        onClick={() => clearPendingMedia()}
                        aria-label={pendingVoice ? t('messagesRemoveVoice') : t('messagesRemoveImage')}
                      >
                        ×
                      </button>
                    </div>
                  </div>
                )}

                <div class="hailuo-chat-composer dark:to-zinc-900">
                  <div class="flex items-end gap-2">
                    <input
                      ref={imageInputRef}
                      type="file"
                      accept="image/*"
                      class="hidden"
                      disabled={recording}
                      onChange={(e) => {
                        const file = (e.target as HTMLInputElement).files?.[0] ?? null;
                        handlePickImage(file);
                        (e.target as HTMLInputElement).value = '';
                      }}
                    />
                    <button
                      type="button"
                      class="mb-0.5 rounded-full p-2 text-zinc-600 hover:bg-zinc-200 disabled:opacity-40 dark:text-zinc-300 dark:hover:bg-zinc-800"
                      disabled={recording}
                      title={t('messagesAttachImage')}
                      aria-label={t('messagesAttachImage')}
                      onClick={() => imageInputRef.current?.click()}
                    >
                      <Paperclip size={20} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      class={`mb-0.5 rounded-full p-2 disabled:opacity-40 ${
                        recording
                          ? 'bg-rose-600 text-white hover:bg-rose-500'
                          : 'text-zinc-600 hover:bg-zinc-200 dark:text-zinc-300 dark:hover:bg-zinc-800'
                      }`}
                      title={recording ? t('messagesStopRecording') : t('messagesRecordVoice')}
                      aria-label={recording ? t('messagesStopRecording') : t('messagesRecordVoice')}
                      aria-pressed={recording}
                      onClick={() => toggleVoiceRecording()}
                    >
                      {recording ? (
                        <Square size={18} aria-hidden="true" />
                      ) : (
                        <Mic size={20} aria-hidden="true" />
                      )}
                    </button>
                    <span
                      class="mb-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-full border-[4px] text-xs font-bold text-white"
                      style={{ backgroundColor: meAvatarColors.primary, borderColor: meAvatarColors.ring }}
                      aria-hidden="true"
                      title={`@${meDisplay}`}
                    >
                      {senderLetter(meDisplay)}
                    </span>
                    {/* UX-MOBILE-FEED-CHAT-1：与记录/群聊同构 — 边框在 textarea，focus 环贴边 */}
                    <textarea
                      class="hailuo-focus-field max-h-28 min-h-[2.75rem] flex-1 resize-none rounded-2xl border border-zinc-200 bg-white px-3 py-2 text-sm leading-5 text-zinc-900 outline-none placeholder:text-zinc-400 disabled:cursor-not-allowed disabled:opacity-50 dark:border-zinc-600 dark:bg-zinc-900 dark:text-zinc-100 dark:placeholder:text-zinc-500"
                      placeholder={t('messagesComposePlaceholder')}
                      rows={1}
                      value={compose}
                      onInput={(e) => {
                        const el = e.target as HTMLTextAreaElement;
                        setCompose(el.value);
                        el.style.height = 'auto';
                        el.style.height = `${Math.min(el.scrollHeight, 112)}px`;
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && !e.shiftKey) {
                          e.preventDefault();
                          // 输入法组合态下的回车用于确认候选词，不发送消息（Safari 确认回车可能带 keyCode 229）
                          if (e.isComposing || e.keyCode === 229) return;
                          if (canSend) void handleSend();
                        }
                      }}
                    />
                    <button
                      type="button"
                      class="mb-0.5 rounded-full bg-gradient-to-br from-sky-500 to-sky-600 px-4 py-2 text-sm font-semibold text-white shadow-md shadow-sky-500/30 hover:from-sky-600 hover:to-sky-700 disabled:cursor-not-allowed disabled:opacity-50"
                      disabled={!canSend || !peerHandle.trim()}
                      onClick={() => void handleSend()}
                    >
                      {t('messagesSend')}
                    </button>
                  </div>
                </div>
              </section>
            )}
          </div>
        </div>
      </div>

      {/* UX-MSG-LEFT-1：左栏「加好友」→ 输入 handle 或粘贴加好友链接 */}
      <AddFriendDialog
        open={addFriendOpen}
        onClose={() => setAddFriendOpen(false)}
      />

      <ConfirmDialog
        open={deleteConfirmOpen}
        pending={deletingConversation}
        title={t('messagesDeleteDialogTitle')}
        body={<p>{t('messagesDeleteConfirm')}</p>}
        cancelLabel={t('messagesDeleteDialogCancel')}
        confirmLabel={t('messagesDeleteDialogConfirm')}
        confirmPendingLabel={t('messagesDeleteDialogPending')}
        icon={<Trash2 size={20} strokeWidth={2} aria-hidden="true" />}
        confirmClassName="rounded-full bg-rose-600 px-4 py-2 text-sm font-semibold text-white shadow-sm transition hover:bg-rose-700 disabled:cursor-wait disabled:opacity-70 dark:bg-rose-500 dark:hover:bg-rose-400"
        onCancel={() => {
          if (!deletingConversation) setDeleteConfirmOpen(false);
        }}
        onConfirm={() => void confirmDeleteConversation()}
      />
    </div>
  );
}
