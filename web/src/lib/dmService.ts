import { isQuotaExceeded } from './idbErrors';
/**
 * M10-4：私信发送、解密、hydrate 编排（浏览器端）。
 */
import { randomDmNonceHex } from '@hailuo/shared-crypto';
import type { DmEnvelope, MessagingMediaSigned } from '@hailuo/shared-types';
import {
  buildMessagingMediaSigned,
  decryptMessagingMediaBytes,
  encryptMessagingMediaBytes,
} from '@hailuo/shared-crypto';
import { ApiError } from './errors';
import {
  decryptDmCiphertext,
  deriveConversationId,
  deriveIdentityPublicKeyHex,
  deriveMessageKeyForReceive,
  deriveMessageKeyForSend,
  encryptDmPlaintext,
  generateDmIdentityKeyPair,
  generateEphemeralKeyPair,
  newDmMessageId,
  unwrapIdentityPrivateKey,
  unwrapSessionKeyPayload,
  wrapIdentityPrivateKey,
  wrapSessionKeyPayload,
  type DmSessionKeyPayload,
  type DmWrappedIdentityJson,
  type DmWrappedKeyJson,
} from './dmCrypto';
import {
  deleteDmPlaintextByConversation,
  deleteDmSessionKeysByConversation,
  deleteDmSummary,
  getDmBackfillState,
  getDmIdentity,
  getDmPlaintext,
  getDmSessionKey,
  listDmPlaintexts,
  listDmSessionKeys,
  listDmSummaryRecords,
  messageKeyFromHex,
  messageKeyToHex,
  recordDmMessageSummary,
  saveDmBackfillState,
  saveDmIdentity,
  saveDmPlaintext,
  saveDmSessionKey,
  type DmBackfillDirectionRecord,
  type DmMediaView,
  type DmPlaintextRecord,
} from './dmLocalDb';
import { createWorkerBClient } from './api';
import type { createWorkerAClient, DmMessageItem, DmWrappedKeyItem } from './workerA';
import { setDmLegacyIdentityPending } from './dmSession';
import {
  advanceDmListPage,
  parseDmHistoryCursor,
  serializeDmHistoryCursor,
  type DmHistorySideState,
  type DmListPageProgress,
} from './dmListCursor';
import { businessUnwrapMaterials, requireVaultWrapMaterial } from './vaultWrapMaterial';
import {
  fetchDmMessagingCiphertext,
  newClientMessagingMediaId,
  uploadDmMessagingMedia,
} from './messagingMediaClient';
import {
  isCallSignalPayload,
  type CallSignalPayload,
} from './rtc/types';

type WorkerAClient = ReturnType<typeof createWorkerAClient>;
/** 兼容旧调用方传入的浏览器 Worker B client；DM-PEER-PUBKEY-1 起不再用于投递。 */
type WorkerBClient = ReturnType<typeof createWorkerBClient>;

async function unwrapIdentityFlexible(
  wrapped: DmWrappedIdentityJson,
  passwordHash?: string | null,
): Promise<string> {
  const materials = businessUnwrapMaterials(passwordHash);
  if (materials.length === 0) throw new Error('缺少密钥材料，无法解开私信身份');
  let last: unknown;
  for (const material of materials) {
    try {
      return await unwrapIdentityPrivateKey(wrapped, material);
    } catch (err) {
      last = err;
    }
  }
  throw last instanceof Error ? last : new Error('无法解开私信身份包裹');
}

/** 解开会话密钥包裹并保留 pub/priv；旧 32 字节包裹只有 message_key_hex。 */
async function unwrapSessionPayloadFlexible(
  wrapped: DmWrappedKeyJson,
  conversationId: string,
  passwordHash?: string | null,
): Promise<DmSessionKeyPayload> {
  const materials = businessUnwrapMaterials(passwordHash);
  if (materials.length === 0) throw new Error('缺少密钥材料，无法解开私信会话钥');
  let last: unknown;
  for (const material of materials) {
    try {
      return await unwrapSessionKeyPayload(wrapped, material, conversationId);
    } catch (err) {
      last = err;
    }
  }
  throw last instanceof Error ? last : new Error('无法解开私信会话钥包裹');
}

export interface DmConversationSummary {
  readonly conversation_id: string;
  readonly peer_handle: string;
  readonly last_message_at: string;
  readonly last_preview: string;
  readonly unread_count: number;
}

const KEY_EPOCH = 1;

/**
 * 会话密钥包裹列表短缓存：一次收/发同步会解密几十条，逐条拉 `/api/dm/wrapped-keys`
 * 会让 1s 轮询变成几十个子请求。5s TTL + 写后失效足够。
 */
const WRAPPED_KEYS_TTL_MS = 5_000;
let wrappedKeysCache: { at: number; items: readonly DmWrappedKeyItem[] } | null = null;

async function listDmWrappedKeysCached(
  client: WorkerAClient,
): Promise<readonly DmWrappedKeyItem[]> {
  if (wrappedKeysCache && Date.now() - wrappedKeysCache.at < WRAPPED_KEYS_TTL_MS) {
    return wrappedKeysCache.items;
  }
  const { items } = await client.listDmWrappedKeys();
  wrappedKeysCache = { at: Date.now(), items };
  return items;
}

function invalidateWrappedKeysCache(): void {
  wrappedKeysCache = null;
}

/** 用户点击「重新加载历史」时强制下次读取最新 D1 会话钥包裹，不用 5 秒短缓存。 */
export function invalidateDmWrappedKeysCache(): void {
  invalidateWrappedKeysCache();
}
const MAX_DM_IMAGE_BYTES = 10 * 1024 * 1024;
/** M10-P3：短语音条上限（与 Messaging Media KV 兜底兼容）。 */
export const MAX_DM_VOICE_BYTES = 5 * 1024 * 1024;
export const MAX_DM_VOICE_DURATION_MS = 60_000;

interface DmPlaintextPayloadV1 {
  readonly v: 1;
  readonly text: string;
  readonly media_meta?: readonly {
    readonly media_id: string;
    readonly mime: string;
    readonly width?: number;
    readonly height?: number;
    readonly duration_ms?: number;
  }[];
}

export type DecryptedDmContent =
  | { readonly kind: 'chat'; readonly text: string; readonly media?: readonly DmMediaView[] }
  | {
      readonly kind: 'call_signal';
      readonly signal: CallSignalPayload;
    };

function isAudioMime(mime: string | undefined): boolean {
  return Boolean(mime?.startsWith('audio/'));
}

/** 会话列表预览：无正文时按媒体类型占位。 */
export function dmMediaListPreview(media?: readonly DmMediaView[]): string {
  if (!media?.length) return '';
  return isAudioMime(media[0]?.mime) ? '[语音]' : '[图片]';
}

function serializeDmPlaintextPayload(
  text: string,
  mediaMeta?: DmPlaintextPayloadV1['media_meta'],
): string {
  if (!mediaMeta?.length) return text;
  const payload: DmPlaintextPayloadV1 = { v: 1, text, media_meta: mediaMeta };
  return JSON.stringify(payload);
}

function serializeCallSignalPayload(signal: CallSignalPayload): string {
  return JSON.stringify(signal);
}

function parseDmPlaintextPayload(raw: string): {
  text: string;
  mediaMeta?: DmPlaintextPayloadV1['media_meta'];
  callSignal?: CallSignalPayload;
} {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (isCallSignalPayload(parsed)) {
      return { text: '', callSignal: parsed };
    }
    const chat = parsed as DmPlaintextPayloadV1;
    if (chat?.v === 1 && typeof chat.text === 'string') {
      return { text: chat.text, mediaMeta: chat.media_meta };
    }
  } catch {
    // 旧版纯文本 ciphertext
  }
  return { text: raw };
}

async function readImageDimensions(file: File): Promise<{ width?: number; height?: number }> {
  if (typeof window === 'undefined') return {};
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      resolve({ width: img.naturalWidth, height: img.naturalHeight });
      URL.revokeObjectURL(url);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      resolve({});
    };
    img.src = url;
  });
}

async function hydrateDmMediaView(
  client: WorkerAClient,
  item: DmMessageItem,
  messageKey: Uint8Array,
  mediaMeta: NonNullable<DmPlaintextPayloadV1['media_meta']>[number],
  envelopeMedia: MessagingMediaSigned,
): Promise<DmMediaView | null> {
  try {
    const cipher = await fetchDmMessagingCiphertext(client, {
      envelopeMedia,
      messageId: item.message_id,
      conversationId: item.conversation_id,
      direction: item.direction,
    });
    const plainBytes = await decryptMessagingMediaBytes(
      cipher,
      messageKey,
      item.message_id,
      envelopeMedia.media_id,
      envelopeMedia.ciphertext_sha256,
    );
    const plainView = new Uint8Array(plainBytes);
    const blob = new Blob([plainView], { type: mediaMeta.mime || 'image/jpeg' });
    return {
      media_id: mediaMeta.media_id,
      mime: mediaMeta.mime,
      width: mediaMeta.width,
      height: mediaMeta.height,
      duration_ms: mediaMeta.duration_ms,
      object_url: URL.createObjectURL(blob),
    };
  } catch {
    return null;
  }
}

export type DmIdentityHydrateResult = 'restored' | 'created' | 'legacy_pending';

/**
 * 登录 hydrate：从 D1 包裹身份恢复或首次创建，禁止静默覆盖存量 dm_pubkey。
 * M-VAULT-5：新建/写回挂 vault；解开先试 vault，再试 password_hash（至 M-VAULT-7）。
 */
export async function hydrateDmWrappedIdentity(
  client: WorkerAClient,
  passwordHash: string,
): Promise<DmIdentityHydrateResult> {
  const me = await client.getMe();
  const local = await getDmIdentity();
  if (local) {
    const pub = await deriveIdentityPublicKeyHex(local.private_key_hex);
    if (!me.dm_pubkey) {
      // DM-PEER-PUBKEY-1：本地有私钥但服务端 users.dm_pubkey 为空。
      // 旧逻辑直接返回 restored，导致公开资料永远没有 dm_pubkey（对端一直报未配置）。
      // 这里补登记公钥；PUT /api/me/dm-pubkey 会同步 users.dm_pubkey + STATE_KV。
      await client.setDmPubkey(pub);
      setDmLegacyIdentityPending(false);
      return 'restored';
    }
    if (pub.toLowerCase() === me.dm_pubkey.toLowerCase()) {
      setDmLegacyIdentityPending(false);
      return 'restored';
    }
  }

  const remote = await client.getDmWrappedIdentity();
  if (remote) {
    // 凭证重置 / 保险箱重建后，旧身份私钥可能已无法用当前材料解开：
    // 归入 legacy_pending（可行动态）而不是抛普通 Error，让消息页展示明确提示并引导重新生成身份。
    let privateKeyHex = '';
    let pubHex = '';
    try {
      const wrapped = JSON.parse(remote.wrapped_identity_json) as DmWrappedIdentityJson;
      privateKeyHex = await unwrapIdentityFlexible(wrapped, passwordHash);
      pubHex = await deriveIdentityPublicKeyHex(privateKeyHex);
    } catch {
      setDmLegacyIdentityPending(true);
      return 'legacy_pending';
    }
    if (pubHex.toLowerCase() !== remote.public_key_hex.toLowerCase()) {
      setDmLegacyIdentityPending(true);
      return 'legacy_pending';
    }
    if (me.dm_pubkey && me.dm_pubkey.toLowerCase() !== pubHex.toLowerCase()) {
      setDmLegacyIdentityPending(true);
      return 'legacy_pending';
    }
    await saveDmIdentity({ public_key_hex: pubHex, private_key_hex: privateKeyHex });
    if (!me.dm_pubkey) {
      // 服务端 users.dm_pubkey 为空（历史从云端恢复的路径漏登记）→ 补登记公开公钥，
      // 否则对端永远拿不到 dm_pubkey（DM-PEER-PUBKEY-1）。
      await client.setDmPubkey(pubHex);
    }
    setDmLegacyIdentityPending(false);
    return 'restored';
  }

  if (me.dm_pubkey) {
    setDmLegacyIdentityPending(true);
    return 'legacy_pending';
  }

  const vault = requireVaultWrapMaterial();
  const pair = await generateDmIdentityKeyPair();
  const wrappedJson = await wrapIdentityPrivateKey(pair.privateKeyHex, vault);
  await client.putDmWrappedIdentity({
    public_key_hex: pair.publicKeyHex,
    wrapped_identity_json: JSON.stringify(wrappedJson),
  });
  await saveDmIdentity({
    public_key_hex: pair.publicKeyHex,
    private_key_hex: pair.privateKeyHex,
  });
  setDmLegacyIdentityPending(false);
  return 'created';
}

/** 设置页显式轮换：生成新身份并原子上传包裹 + dm_pubkey（挂 vault）。 */
export async function rotateDmIdentity(
  client: WorkerAClient,
  _passwordHash?: string,
): Promise<void> {
  const vault = requireVaultWrapMaterial();
  const pair = await generateDmIdentityKeyPair();
  const wrappedJson = await wrapIdentityPrivateKey(pair.privateKeyHex, vault);
  await client.putDmWrappedIdentity({
    public_key_hex: pair.publicKeyHex,
    wrapped_identity_json: JSON.stringify(wrappedJson),
  });
  await saveDmIdentity({
    public_key_hex: pair.publicKeyHex,
    private_key_hex: pair.privateKeyHex,
  });
  setDmLegacyIdentityPending(false);
}

/** 确保本机 X25519 身份存在（须先 hydrateDmWrappedIdentity）。 */
export async function ensureDmIdentity(client: WorkerAClient, passwordHash: string): Promise<void> {
  const result = await hydrateDmWrappedIdentity(client, passwordHash);
  if (result === 'legacy_pending') {
    // 明确说明原因与恢复入口：私信身份密钥不可用（缺备份 / 改密或重置凭证后旧密钥解不开）
    throw new Error(
      '私信身份密钥不可用（缺少云端备份，或改密/重置凭证后旧密钥已无法解开），无法收发私信。请前往「设置 → 私信与隐私」点击「重新生成并备份私信身份」；重新生成后新消息可正常收发，旧消息无法解密',
    );
  }
}

/** 登录后 unwrap D1 会话钥写入本机缓存（vault 优先，旧 password 可回退）。 */
export async function hydrateDmWrappedKeys(
  client: WorkerAClient,
  passwordHash: string,
): Promise<void> {
  wrappedKeysCache = null;
  const { items } = await client.listDmWrappedKeys();
  wrappedKeysCache = { at: Date.now(), items };
  for (const item of items) {
    await unwrapAndCacheSessionKey(item, passwordHash);
  }
}

/**
 * 写回本机会话钥。
 *
 * v2 包裹自带 pub/priv，直接用包裹内容；只有旧 32 字节包裹（无 pub/priv）时才在
 * 同一把 mk 的前提下继承本机 ephemeral，避免把「上一把钥的 ephemeral」错配到新钥。
 */
async function unwrapAndCacheSessionKey(
  item: DmWrappedKeyItem,
  passwordHash: string,
): Promise<void> {
  const wrapped = JSON.parse(item.wrapped_key_json) as DmWrappedKeyJson;
  const payload = await unwrapSessionPayloadFlexible(wrapped, item.conversation_id, passwordHash);
  const existing = await getDmSessionKey(item.conversation_id, item.key_epoch);
  const sameKey = existing?.message_key_hex === payload.message_key_hex;
  await saveDmSessionKey({
    key_id: `${item.conversation_id}:${item.key_epoch}`,
    conversation_id: item.conversation_id,
    key_epoch: item.key_epoch,
    peer_handle: item.peer_handle,
    message_key_hex: payload.message_key_hex,
    ephemeral_pubkey_hex: payload.ephemeral_pubkey_hex ?? (sameKey ? existing?.ephemeral_pubkey_hex : undefined),
    ephemeral_private_key_hex:
      payload.ephemeral_private_key_hex ?? (sameKey ? existing?.ephemeral_private_key_hex : undefined),
    recipient_dm_pubkey_hex:
      payload.recipient_dm_pubkey_hex ?? (sameKey ? existing?.recipient_dm_pubkey_hex : undefined),
  });
}

/**
 * 改密后 re-wrap 身份私钥与会话密钥（M10-5c）。
 *
 * **P0-7 三段流（2026-09-16 闭环）**：
 *   1. **内存** unwrap 旧 wrap（oldPasswordHash）→ 私钥 → wrap newPasswordHash → newWrapped；
 *      内存 verify（unwrap newWrapped with newPasswordHash）必须等于私钥。
 *   2. **内存** 收集每条会话密钥的 newWrapped（unwrap oldPasswordHash → wrap newPasswordHash）。
 *   3. **服务器** 先 `putDmWrappedIdentity`（单原子写），再逐条 `putDmWrappedKey`。
 *      - 步骤 3 任一抛错 → throw，**本地状态不变**；旧 wrap 仍能解锁旧消息（用户可重试）。
 *      - 步骤 4 全部成功 → **本地** `saveDmIdentity` + `saveDmSessionKey`。
 *   legacy 状态（`legacy_pending`）→ 抛错，引导用户走"重新生成并备份"流程而非 rewrap。
 */
export async function rewrapAllDmSecrets(
  client: WorkerAClient,
  oldPasswordHash: string,
  newPasswordHash: string,
): Promise<void> {
  // ─── ① 内存 unwrap + wrap + verify 身份私钥 ───
  const identity = await client.getDmWrappedIdentity();
  let nextWrappedIdentityJson: string | null = null;
  let nextIdentityPublicKeyHex: string | null = null;
  let verifiedPrivateKeyHex: string | null = null;

  // M-VAULT-5：新包裹挂 vault；旧材料仅用于解开存量
  const vault = requireVaultWrapMaterial();
  void newPasswordHash; // 改密主路径已不再调用；保留参数兼容旧调用方

  if (identity) {
    const wrapped = JSON.parse(identity.wrapped_identity_json) as DmWrappedIdentityJson;
    const privateKeyHex = await unwrapIdentityFlexible(wrapped, oldPasswordHash);
    const pubHex = await deriveIdentityPublicKeyHex(privateKeyHex);
    const nextWrapped = await wrapIdentityPrivateKey(privateKeyHex, vault);
    const verified = await unwrapIdentityPrivateKey(nextWrapped, vault);
    if (verified !== privateKeyHex) {
      throw new Error('re-wrap 身份私钥验证失败（vault 不能解开 newWrapped）');
    }
    nextWrappedIdentityJson = JSON.stringify(nextWrapped);
    nextIdentityPublicKeyHex = pubHex;
    verifiedPrivateKeyHex = privateKeyHex;
  }

  // ─── ② 内存 unwrap + wrap 每条会话密钥（保留 pub/priv，换客户端仍可发信）───
  const { items } = await client.listDmWrappedKeys();
  const rewrappedKeys: Array<{
    conversation_id: string;
    key_epoch: number;
    peer_handle: string;
    wrapped_key_json: string;
    payload: DmSessionKeyPayload;
  }> = [];
  for (const item of items) {
    const wrapped = JSON.parse(item.wrapped_key_json) as DmWrappedKeyJson;
    const payload = await unwrapSessionPayloadFlexible(wrapped, item.conversation_id, oldPasswordHash);
    const next = await wrapSessionKeyPayload(payload, vault, item.conversation_id, item.key_epoch);
    const verifiedKey = await unwrapSessionKeyPayload(next, vault, item.conversation_id);
    if (
      verifiedKey.message_key_hex !== payload.message_key_hex ||
      verifiedKey.ephemeral_pubkey_hex !== payload.ephemeral_pubkey_hex ||
      verifiedKey.ephemeral_private_key_hex !== payload.ephemeral_private_key_hex ||
      verifiedKey.recipient_dm_pubkey_hex !== payload.recipient_dm_pubkey_hex
    ) {
      throw new Error(
        `re-wrap 会话密钥验证失败（conversation_id=${item.conversation_id}）`,
      );
    }
    rewrappedKeys.push({
      conversation_id: item.conversation_id,
      key_epoch: item.key_epoch,
      peer_handle: item.peer_handle,
      wrapped_key_json: JSON.stringify(next),
      payload,
    });
  }

  // ─── ③ 服务器写入（先 identity，再逐条 session key）───
  if (nextWrappedIdentityJson && nextIdentityPublicKeyHex) {
    await client.putDmWrappedIdentity({
      public_key_hex: nextIdentityPublicKeyHex,
      wrapped_identity_json: nextWrappedIdentityJson,
    });
  }
  for (const item of rewrappedKeys) {
    await client.putDmWrappedKey({
      conversation_id: item.conversation_id,
      key_epoch: item.key_epoch,
      peer_handle: item.peer_handle,
      wrapped_key_json: item.wrapped_key_json,
    });
  }
  invalidateWrappedKeysCache();

  // ─── ④ 服务器全成功后，才写本地（失败抛错时本地状态不变）───
  if (verifiedPrivateKeyHex && nextIdentityPublicKeyHex) {
    await saveDmIdentity({
      public_key_hex: nextIdentityPublicKeyHex,
      private_key_hex: verifiedPrivateKeyHex,
    });
    setDmLegacyIdentityPending(false);
  }
  for (const item of rewrappedKeys) {
    // 保留 pub/priv：改密后换客户端仍能用同一把会话钥继续发信
    await saveDmSessionKey({
      key_id: `${item.conversation_id}:${item.key_epoch}`,
      conversation_id: item.conversation_id,
      key_epoch: item.key_epoch,
      peer_handle: item.peer_handle,
      message_key_hex: item.payload.message_key_hex,
      ephemeral_pubkey_hex: item.payload.ephemeral_pubkey_hex,
      ephemeral_private_key_hex: item.payload.ephemeral_private_key_hex,
      recipient_dm_pubkey_hex: item.payload.recipient_dm_pubkey_hex,
    });
  }
}

/**
 * 改密后 re-wrap 全部会话密钥（M10-3b · 仅 keys，不动 identity）。
 *
 * 行为对齐 `rewrapAllDmSecrets` 的 P0-7 三段流：
 *   1. 内存 unwrap + wrap + verify 每条
 *   2. 服务器逐条 put（任一失败抛错，已上传的不回滚）
 *   3. 服务器全成功后，本地逐条 save（任一失败抛错，**未写的不写**）
 *
 * 用于 `requires_dm_key_rewrap` 但 identity 已是 legacy 或本机尚未 hydrate 时的"只 rewrap keys"路径。
 */
export async function rewrapAllDmKeys(
  client: WorkerAClient,
  oldPasswordHash: string,
  newPasswordHash: string,
): Promise<void> {
  const vault = requireVaultWrapMaterial();
  void newPasswordHash;
  const { items } = await client.listDmWrappedKeys();
  const rewrappedKeys: Array<{
    conversation_id: string;
    key_epoch: number;
    peer_handle: string;
    wrapped_key_json: string;
    payload: DmSessionKeyPayload;
  }> = [];
  // ① 内存 unwrap + wrap + verify（新包裹挂 vault，保留 pub/priv）
  for (const item of items) {
    const wrapped = JSON.parse(item.wrapped_key_json) as DmWrappedKeyJson;
    const payload = await unwrapSessionPayloadFlexible(wrapped, item.conversation_id, oldPasswordHash);
    const next = await wrapSessionKeyPayload(payload, vault, item.conversation_id, item.key_epoch);
    const verifiedKey = await unwrapSessionKeyPayload(next, vault, item.conversation_id);
    if (
      verifiedKey.message_key_hex !== payload.message_key_hex ||
      verifiedKey.ephemeral_pubkey_hex !== payload.ephemeral_pubkey_hex ||
      verifiedKey.ephemeral_private_key_hex !== payload.ephemeral_private_key_hex ||
      verifiedKey.recipient_dm_pubkey_hex !== payload.recipient_dm_pubkey_hex
    ) {
      throw new Error(`re-wrap 会话密钥验证失败（conversation_id=${item.conversation_id}）`);
    }
    rewrappedKeys.push({
      conversation_id: item.conversation_id,
      key_epoch: item.key_epoch,
      peer_handle: item.peer_handle,
      wrapped_key_json: JSON.stringify(next),
      payload,
    });
  }
  // ② 服务器写入（任一抛错 → throw，**本地状态不变**）
  for (const item of rewrappedKeys) {
    await client.putDmWrappedKey({
      conversation_id: item.conversation_id,
      key_epoch: item.key_epoch,
      peer_handle: item.peer_handle,
      wrapped_key_json: item.wrapped_key_json,
    });
  }
  invalidateWrappedKeysCache();
  // ③ 服务器全成功后，本地写入（保留 pub/priv）
  for (const item of rewrappedKeys) {
    await saveDmSessionKey({
      key_id: `${item.conversation_id}:${item.key_epoch}`,
      conversation_id: item.conversation_id,
      key_epoch: item.key_epoch,
      peer_handle: item.peer_handle,
      message_key_hex: item.payload.message_key_hex,
      ephemeral_pubkey_hex: item.payload.ephemeral_pubkey_hex,
      ephemeral_private_key_hex: item.payload.ephemeral_private_key_hex,
      recipient_dm_pubkey_hex: item.payload.recipient_dm_pubkey_hex,
    });
  }
}

interface ResolvedSendSession {
  readonly epoch: number;
  readonly messageKey: Uint8Array;
  readonly ephemeralPub: string;
}

/**
 * 发信会话钥解析（MULTI-CLIENT-KEY-1）。
 *
 * 同一 conversation + epoch 只维护一把共享钥：
 *   1. 本机缓存有 `mk + pub + priv` → 直接复用（只有自己生成过 ephemeral 才允许发信）。
 *   2. 否则从本节点 D1 包裹里找同一会话、带 `mk + pub + priv` 的最大 epoch，解开后复用。
 *   3. 都没有（首次通信 / 旧包只有裸 mk）→ 用 `max(epoch)+1` 新建，**绝不覆盖旧 epoch**，
 *      否则旧消息会因同一 epoch 换钥而永久解不开。
 */
async function resolveMessageKeyForSend(
  conversationId: string,
  peerHandle: string,
  recipientDmPubkey: string,
  passwordHash: string,
  client: WorkerAClient,
): Promise<ResolvedSendSession> {
  // KEY-ROTATE-RECIPIENT-1：只复用「目标收件人仍是这个 dm_pubkey」的会话密钥。
  // 对端重新生成私信身份后 dm_pubkey 变化：继续复用旧钥会导致对端用新身份私钥推导不出
  // 同一把消息密钥（对端能收我们的，我们收不到对端的）；这里检测到不匹配就新建下一个 epoch。
  const targetRecipientPubkey = recipientDmPubkey.trim().toLowerCase();
  if (!targetRecipientPubkey) {
    throw new Error('对方尚未配置私信公钥，无法发送');
  }
  const localRows = (await listDmSessionKeys()).filter(
    (row) => row.conversation_id === conversationId,
  );
  // 只有“自己生成过 ephemeral 私钥”且目标公钥仍匹配的会话钥才允许发信：
  // 接收端采纳的钥没有私钥，用它发信时对端只能靠 ECDH 推导，历史钥一旦分叉就永远解不开（2026-11-26 实测踩坑）。
  // 旧版记录缺 recipient_dm_pubkey_hex → 视为不匹配，自动轮换到新 epoch。
  const usableLocal = localRows
    .filter(
      (row) =>
        row.message_key_hex &&
        row.ephemeral_pubkey_hex &&
        row.ephemeral_private_key_hex &&
        (row.recipient_dm_pubkey_hex ?? '').trim().toLowerCase() === targetRecipientPubkey,
    )
    .sort((a, b) => b.key_epoch - a.key_epoch);
  if (usableLocal[0]) {
    return {
      epoch: usableLocal[0].key_epoch,
      messageKey: messageKeyFromHex(usableLocal[0].message_key_hex),
      ephemeralPub: usableLocal[0].ephemeral_pubkey_hex as string,
    };
  }

  const items = await listDmWrappedKeysCached(client);
  const remoteRows = items
    .filter((row) => row.conversation_id === conversationId)
    .sort((a, b) => b.key_epoch - a.key_epoch);
  for (const row of remoteRows) {
    try {
      const wrapped = JSON.parse(row.wrapped_key_json) as DmWrappedKeyJson;
      const payload = await unwrapSessionPayloadFlexible(wrapped, conversationId, passwordHash);
      if (
        !payload.message_key_hex ||
        !payload.ephemeral_pubkey_hex ||
        !payload.ephemeral_private_key_hex ||
        (payload.recipient_dm_pubkey_hex ?? '').trim().toLowerCase() !== targetRecipientPubkey
      ) {
        continue;
      }
      await saveDmSessionKey({
        key_id: `${conversationId}:${row.key_epoch}`,
        conversation_id: conversationId,
        key_epoch: row.key_epoch,
        peer_handle: peerHandle,
        message_key_hex: payload.message_key_hex,
        ephemeral_pubkey_hex: payload.ephemeral_pubkey_hex,
        ephemeral_private_key_hex: payload.ephemeral_private_key_hex,
        recipient_dm_pubkey_hex: payload.recipient_dm_pubkey_hex,
      });
      return {
        epoch: row.key_epoch,
        messageKey: messageKeyFromHex(payload.message_key_hex),
        ephemeralPub: payload.ephemeral_pubkey_hex,
      };
    } catch {
      // 单个包裹解不开（旧 password 世代 / 损坏）→ 尝试下一行，最后才新建
    }
  }

  const knownEpochs = [...localRows, ...remoteRows].map((row) => row.key_epoch);
  const nextEpoch = knownEpochs.length === 0 ? KEY_EPOCH : Math.max(...knownEpochs) + 1;
  const eph = await generateEphemeralKeyPair();
  const messageKey = await deriveMessageKeyForSend(
    eph.privateKeyHex,
    targetRecipientPubkey,
    conversationId,
  );
  void passwordHash; // 写路径改挂 vault；参数保留兼容 SendDmInput
  const vault = requireVaultWrapMaterial();
  const wrapped = await wrapSessionKeyPayload(
    {
      message_key_hex: messageKeyToHex(messageKey),
      ephemeral_pubkey_hex: eph.publicKeyHex,
      ephemeral_private_key_hex: eph.privateKeyHex,
      recipient_dm_pubkey_hex: targetRecipientPubkey,
    },
    vault,
    conversationId,
    nextEpoch,
  );
  await client.putDmWrappedKey({
    conversation_id: conversationId,
    key_epoch: nextEpoch,
    peer_handle: peerHandle,
    wrapped_key_json: JSON.stringify(wrapped),
  });
  invalidateWrappedKeysCache();
  await saveDmSessionKey({
    key_id: `${conversationId}:${nextEpoch}`,
    conversation_id: conversationId,
    key_epoch: nextEpoch,
    peer_handle: peerHandle,
    message_key_hex: messageKeyToHex(messageKey),
    ephemeral_pubkey_hex: eph.publicKeyHex,
    ephemeral_private_key_hex: eph.privateKeyHex,
    recipient_dm_pubkey_hex: targetRecipientPubkey,
  });
  return { epoch: nextEpoch, messageKey, ephemeralPub: eph.publicKeyHex };
}

interface MessageKeyCandidate {
  readonly key: Uint8Array;
  readonly source: 'local' | 'remote' | 'derived';
  readonly payload?: DmSessionKeyPayload;
}

/**
 * 收信候选钥（按可信度排序）：本机缓存 → D1 包裹 → 信封 ephemeral + 身份私钥推导。
 * 逐把尝试解密，避免“同一 epoch 存了另一方向的钥”时静默丢消息。
 */
async function listMessageKeyCandidates(
  item: DmMessageItem,
  passwordHash: string,
  client: WorkerAClient,
): Promise<{ candidates: MessageKeyCandidate[]; wrappedKeyUnavailable: boolean }> {
  let wrappedKeyUnavailable = false;
  const candidates: MessageKeyCandidate[] = [];
  const seen = new Set<string>();
  const push = (candidate: MessageKeyCandidate) => {
    const hex = messageKeyToHex(candidate.key).toLowerCase();
    if (seen.has(hex)) return;
    seen.add(hex);
    candidates.push(candidate);
  };

  const cached = await getDmSessionKey(item.conversation_id, item.envelope.key_epoch);
  if (cached?.message_key_hex) {
    push({ key: messageKeyFromHex(cached.message_key_hex), source: 'local' });
  }

  try {
    const items = await listDmWrappedKeysCached(client);
    const row = items.find(
      (entry) =>
        entry.conversation_id === item.conversation_id &&
        entry.key_epoch === item.envelope.key_epoch,
    );
    if (row) {
      try {
        const wrapped = JSON.parse(row.wrapped_key_json) as DmWrappedKeyJson;
        const payload = await unwrapSessionPayloadFlexible(wrapped, item.conversation_id, passwordHash);
        push({ key: messageKeyFromHex(payload.message_key_hex), source: 'remote', payload });
      } catch {
        // 包裹已存在但当前密钥材料解不开（旧密码世代 / 旧 vault / 旧身份已丢失）：
        // 属于永久解密失败，继续尝试 ECDH 推导，不能冒充“密钥暂不可用”让重新加载无限失败。
      }
    }
  } catch {
    wrappedKeyUnavailable = true;
    // D1 包裹接口临时不可用不阻断：下面还有 ECDH 推导
  }

  const identity = await getDmIdentity();
  if (identity) {
    try {
      const derived = await deriveMessageKeyForReceive(
        item.envelope.ephemeral_pubkey,
        identity.private_key_hex,
        item.conversation_id,
      );
      push({ key: derived, source: 'derived' });
    } catch {
      // ephemeral 公钥格式异常时跳过
    }
  }

  if (!candidates.length && !wrappedKeyUnavailable) throw new DmIdentityUnavailableError();
  return { candidates, wrappedKeyUnavailable };
}

/** 解密成功后的收信侧缓存：不改写另一方向的同名 epoch 钥，避免互相覆盖。 */
async function cacheReceivedSessionKey(
  item: DmMessageItem,
  candidate: MessageKeyCandidate,
  client: WorkerAClient,
): Promise<void> {
  const local = await getDmSessionKey(item.conversation_id, item.envelope.key_epoch);
  const same = local?.message_key_hex === messageKeyToHex(candidate.key);
  if (!same) {
    await saveDmSessionKey({
      key_id: `${item.conversation_id}:${item.envelope.key_epoch}`,
      conversation_id: item.conversation_id,
      key_epoch: item.envelope.key_epoch,
      peer_handle: item.peer_handle,
      message_key_hex: messageKeyToHex(candidate.key),
      // 收信侧只拿到对方信封里的 ephemeral 公钥，无私钥
      ephemeral_pubkey_hex: candidate.payload?.ephemeral_pubkey_hex ?? item.envelope.ephemeral_pubkey,
      ephemeral_private_key_hex: candidate.payload?.ephemeral_private_key_hex,
    });
  }
  // D1 包裹只在“本机没有对应 epoch 行 / 行内缺 mk”时补写；同名 epoch 已有钥则不覆盖
  if (!candidate.payload) {
    try {
      const items = await listDmWrappedKeysCached(client);
      const exists = items.some(
        (entry) =>
          entry.conversation_id === item.conversation_id &&
          entry.key_epoch === item.envelope.key_epoch,
      );
      if (!exists) {
        const vault = requireVaultWrapMaterial();
        const wrapped = await wrapSessionKeyPayload(
          {
            message_key_hex: messageKeyToHex(candidate.key),
            ephemeral_pubkey_hex: item.envelope.ephemeral_pubkey,
          },
          vault,
          item.conversation_id,
          item.envelope.key_epoch,
        );
        await client.putDmWrappedKey({
          conversation_id: item.conversation_id,
          key_epoch: item.envelope.key_epoch,
          peer_handle: item.peer_handle,
          wrapped_key_json: JSON.stringify(wrapped),
        });
        invalidateWrappedKeysCache();
      }
    } catch {
      // 写回失败不影响本机解密
    }
  }
}

class DmContentDecryptError extends Error {}
class DmIdentityUnavailableError extends Error {}
class DmWrappedKeyUnavailableError extends Error {}

// 不保存错误原文、节点地址和密钥。页面只展示当前会话对应的失败类别。
export type DmIssue = 'storage' | 'identity' | 'key' | 'decrypt' | 'processing';
export interface DmItemFailure {
  conversationId: string;
  messageId: string;
  reason: DmIssue;
  /** 只保留在本页内存中，用户重试较早消息时定位原页。 */
  historyCursor?: string;
}

function dmFailure(item: DmMessageItem, err: unknown): DmItemFailure {
  const reason = isQuotaExceeded(err) ? 'storage'
    : err instanceof DmIdentityUnavailableError ? 'identity'
    : err instanceof DmWrappedKeyUnavailableError ? 'key'
    : err instanceof DmContentDecryptError ? 'decrypt' : 'processing';
  return { conversationId: item.conversation_id, messageId: item.message_id, reason };
}

export interface DmDecryptOptions {
  /** 回补时关闭附件预取；打开会话/历史分页时默认按需取回媒体。 */
  readonly hydrateMedia?: boolean;
  /** 回补时只解密出摘要与类型，不把正文写入会话明文缓存。 */
  readonly cachePlaintext?: boolean;
}

export async function decryptDmMessageItem(
  item: DmMessageItem,
  passwordHash: string,
  client: WorkerAClient,
  options?: DmDecryptOptions,
): Promise<DecryptedDmContent> {
  const cached = await getDmPlaintext(item.message_id);
  if (cached && (!item.envelope.media || (cached.media?.length ?? 0) > 0 ||
      (options?.hydrateMedia === false && cached.deferredMedia))) {
    return { kind: 'chat', text: cached.plaintext, media: cached.media };
  }
  const header = { ...item.envelope };
  const { candidates, wrappedKeyUnavailable } = await listMessageKeyCandidates(item, passwordHash, client);
  let messageKey: Uint8Array | null = null;
  let matched: MessageKeyCandidate | null = null;
  let decryptedRaw: string | null = null;
  let lastError: unknown;
  for (const candidate of candidates) {
    try {
      decryptedRaw = await decryptDmCiphertext(item.envelope.ciphertext, candidate.key, header);
      messageKey = candidate.key;
      matched = candidate;
      break;
    } catch (err) {
      lastError = err;
    }
  }
  if (!messageKey || !matched || decryptedRaw == null) {
    // 包裹加载失败时仍可能缺少可用会话钥，等待重试。
    if (wrappedKeyUnavailable) throw new DmWrappedKeyUnavailableError('私信会话密钥暂不可用');
    throw new DmContentDecryptError(lastError instanceof Error ? lastError.message : '私信解密失败');
  }
  // 仅加载附件时不再写回会话密钥。
  if (!cached?.deferredMedia) await cacheReceivedSessionKey(item, matched, client);
  const parsed = parseDmPlaintextPayload(decryptedRaw);

  // M-RTC-1：通话信令不入聊天气泡，避免列表预览刷 JSON
  if (parsed.callSignal) {
    return { kind: 'call_signal', signal: parsed.callSignal };
  }

  let media: readonly DmMediaView[] | undefined = cached?.media;
  // C：回补阶段不预取附件，媒体由用户打开会话/加载历史时按需取回。
  if (options?.hydrateMedia !== false && item.envelope.media && parsed.mediaMeta?.[0]) {
    const view = await hydrateDmMediaView(
      client,
      item,
      messageKey,
      parsed.mediaMeta[0],
      item.envelope.media,
    );
    media = view ? [view] : undefined;
  }

  if (options?.cachePlaintext !== false) {
    await saveDmPlaintext({
      message_id: item.message_id,
      conversation_id: item.conversation_id,
      peer_handle: item.peer_handle,
      direction: item.direction,
      plaintext: parsed.text,
      created_at: item.created_at,
      media,
      ...(options?.hydrateMedia === false && item.envelope.media && parsed.mediaMeta?.[0]
        ? { deferredMedia: item } : {}),
      // R6/D：新设备冷缓存首次解密也要带上发件箱投递态，不能只靠命中旧缓存补状态。
      ...(item.direction === 'outbox'
        ? { delivery_status: normalizeOutboxDeliveryStatus(item.delivery_status) }
        : {}),
    });
  }
  return { kind: 'chat', text: parsed.text, media };
}

export interface SendDmInput {
  readonly client: WorkerAClient;
  /**
   * 历史字段：曾误用于投递。MSG-FIX-1 起投递改按 `recipientWorkerBUrl` 建对端 client；
   * 保留以兼容 pending/retry 形状，调用方可传任意 WorkerBClient。
   */
  readonly api: WorkerBClient;
  readonly senderHandle: string;
  readonly senderWorkerBUrl: string;
  readonly recipientHandle: string;
  readonly recipientWorkerBUrl: string;
  readonly recipientDmPubkey: string;
  readonly plaintext: string;
  readonly passwordHash: string;
  readonly imageFile?: File;
  /** M10-P3：1:1 语音条（与 imageFile 互斥）。 */
  readonly voiceFile?: File;
  readonly voiceDurationMs?: number;
}

/** D：统一出件箱三态；兼容历史 delivered。 */
function normalizeOutboxDeliveryStatus(raw: unknown): 'pending' | 'sent' | 'failed' {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (s === 'sent' || s === 'delivered') return 'sent';
  if (s === 'failed') return 'failed';
  return 'pending';
}

/** 旧响应不得覆盖已确认的终态：sent 最高，failed 不被旧 pending 覆盖。 */
function mergeOutboxDeliveryStatus(
  existing: unknown,
  incoming: unknown,
): 'pending' | 'sent' | 'failed' {
  const cur = normalizeOutboxDeliveryStatus(existing);
  const next = normalizeOutboxDeliveryStatus(incoming);
  if (cur === 'sent') return 'sent';
  if (cur === 'failed' && next === 'pending') return 'failed';
  return next;
}

/** 无响应/超时/5xx 视为结果未知，需要待核对；明确的 4xx 才是确定失败。 */
function isUncertainDeliveryError(err: unknown): boolean {
  if (err instanceof ApiError) {
    if (err.status === 0 || err.status >= 500) return true;
    if (
      err.code === 'REQUEST_TIMEOUT' ||
      err.code === 'DM_PEER_UNREACHABLE' ||
      err.code === 'INTERNAL_ERROR'
    ) {
      return true;
    }
    return false;
  }
  return true;
}

async function saveDmPlaintextBestEffort(record: DmPlaintextRecord): Promise<boolean> {
  try {
    await saveDmPlaintext(record);
    return true;
  } catch {
    // 明文缓存可降级；身份/密钥/签名/鉴权/存档失败仍在调用方中止流程。
    return false;
  }
}

async function patchOutboxStatusBestEffort(
  client: WorkerAClient,
  messageId: string,
  status: 'pending' | 'sent' | 'failed',
): Promise<boolean> {
  try {
    await client.patchDmOutboxDeliveryStatus(messageId, status);
    return true;
  } catch {
    return false;
  }
}

export class DmArchiveFailedError extends Error {
  readonly code = 'DM_ARCHIVE_FAILED';
  readonly record: DmPlaintextRecord;
  readonly envelope: DmEnvelope;
  readonly causeError: unknown;

  constructor(record: DmPlaintextRecord, envelope: DmEnvelope, causeError: unknown) {
    super('发送记录未能确认写入本机发件箱，尚未投递。请重试。');
    this.name = 'DmArchiveFailedError';
    this.record = record;
    this.envelope = envelope;
    this.causeError = causeError;
  }
}

export class DmTicketExpiredError extends Error {
  readonly code = 'DM_RETRY_TICKET_EXPIRED';
  readonly record: DmPlaintextRecord;
  readonly envelope: DmEnvelope;

  constructor(record: DmPlaintextRecord, envelope: DmEnvelope) {
    super('原消息票据已过期，不能再自动重试投递。如需继续发送，请选择作为新消息发送；对方可能已收到原消息，存在重复风险。');
    this.name = 'DmTicketExpiredError';
    this.record = record;
    this.envelope = envelope;
  }
}

export async function sendDmMessage(input: SendDmInput): Promise<DmPlaintextRecord> {
  const {
    client,
    senderHandle,
    senderWorkerBUrl,
    recipientHandle,
    recipientWorkerBUrl,
    recipientDmPubkey,
    plaintext,
    passwordHash,
  } = input;
  void input.api; // MSG-FIX-1：投递不再使用调用方 api
  const trimmed = plaintext.trim();
  if (input.imageFile && input.voiceFile) throw new Error('不能同时发送图片与语音');
  if (!trimmed && !input.imageFile && !input.voiceFile) throw new Error('消息不能为空');
  if (!recipientDmPubkey) throw new Error('对方尚未配置私信公钥，无法发送');
  if (input.imageFile && input.imageFile.size > MAX_DM_IMAGE_BYTES) {
    throw new Error('图片过大，请压缩后重试');
  }
  if (input.voiceFile) {
    if (!isAudioMime(input.voiceFile.type || 'audio/webm')) {
      throw new Error('仅支持语音音频文件');
    }
    if (input.voiceFile.size > MAX_DM_VOICE_BYTES) {
      throw new Error('语音过大，请缩短后重试');
    }
    if (
      input.voiceDurationMs != null &&
      input.voiceDurationMs > MAX_DM_VOICE_DURATION_MS
    ) {
      throw new Error('语音不能超过 60 秒');
    }
  }

  await ensureDmIdentity(client, passwordHash);
  const conversationId = await deriveConversationId(senderHandle, recipientHandle);
  const ticket = await client.issueDmSendTicket({
    recipient_handle: recipientHandle,
    recipient_worker_b_url: recipientWorkerBUrl,
  });

  const resolved = await resolveMessageKeyForSend(
    conversationId,
    recipientHandle,
    recipientDmPubkey,
    passwordHash,
    client,
  );
  const messageKey = resolved.messageKey;
  const ephemeralPub = resolved.ephemeralPub;
  const keyEpoch = resolved.epoch;

  const createdAt = new Date().toISOString();
  const messageId = newDmMessageId();
  let mediaBlock: MessagingMediaSigned | undefined;
  let mediaMeta: DmPlaintextPayloadV1['media_meta'];
  let mediaViews: readonly DmMediaView[] | undefined;

  const attachFile = input.voiceFile ?? input.imageFile;
  if (attachFile) {
    const mediaId = newClientMessagingMediaId();
    const isVoice = Boolean(input.voiceFile);
    const mime = attachFile.type || (isVoice ? 'audio/webm' : 'image/jpeg');
    const dims = isVoice ? {} : await readImageDimensions(attachFile);
    const durationMs = isVoice
      ? Math.max(0, Math.min(input.voiceDurationMs ?? 0, MAX_DM_VOICE_DURATION_MS))
      : undefined;
    const plainBytes = await attachFile.arrayBuffer();
    const encrypted = await encryptMessagingMediaBytes(plainBytes, messageKey, messageId, mediaId);
    const uploaded = await uploadDmMessagingMedia(client, {
      mediaId,
      plainMime: mime,
      ciphertext: encrypted.ciphertext,
    });
    mediaBlock = buildMessagingMediaSigned({
      mediaId: uploaded.media_id,
      senderStorageKey: uploaded.storage_key,
      senderWorkerBUrl,
      sizeBytes: uploaded.size_bytes,
      ciphertextSha256: encrypted.ciphertextSha256,
    });
    mediaMeta = [
      {
        media_id: uploaded.media_id,
        mime,
        width: dims.width,
        height: dims.height,
        duration_ms: durationMs || undefined,
      },
    ];
    mediaViews = [
      {
        media_id: uploaded.media_id,
        mime,
        width: dims.width,
        height: dims.height,
        duration_ms: durationMs || undefined,
        object_url: URL.createObjectURL(new Blob([new Uint8Array(plainBytes)], { type: mime })),
      },
    ];
  }

  const ciphertextPayload = serializeDmPlaintextPayload(trimmed, mediaMeta);
  const unsigned: Omit<DmEnvelope, 'sig' | 'ciphertext'> = {
    v: 1,
    conversation_id: conversationId,
    message_id: messageId,
    sender_handle: senderHandle,
    sender_worker_b_url: senderWorkerBUrl,
    recipient_handle: recipientHandle,
    created_at: createdAt,
    nonce: randomDmNonceHex(16),
    key_epoch: keyEpoch,
    ephemeral_pubkey: ephemeralPub,
    aad_version: 1,
    send_ticket: ticket,
    media: mediaBlock,
  };
  const ciphertext = await encryptDmPlaintext(ciphertextPayload, messageKey, unsigned);
  const signed = await client.signDmEnvelope({ ...unsigned, ciphertext });
  const baseRecord: DmPlaintextRecord = {
    message_id: signed.message_id,
    conversation_id: conversationId,
    peer_handle: recipientHandle,
    direction: 'outbox',
    plaintext: trimmed,
    created_at: createdAt,
    media: mediaViews,
    delivery_status: 'pending',
  };
  // D-1：先确认原信封已写入本机发件箱；响应丢失时按同 ID 单条查询核对，未确认前不投递。
  try {
    await client.saveDmOutbox(signed, { delivery_status: 'pending' });
  } catch (saveErr) {
    let archived = false;
    try {
      const existing = await client.getDmOutboxMessage(signed.message_id);
      archived = existing?.message_id === signed.message_id;
    } catch {
      archived = false;
    }
    if (!archived) throw new DmArchiveFailedError(baseRecord, signed, saveErr);
  }
  // D-2：pending 已存档，先关联原 ID 到本地明文；缓存写失败单独降级，不阻断投递。
  await saveDmPlaintextBestEffort(baseRecord);

  let outcome: 'sent' | 'failed' | 'uncertain' = 'sent';
  let causeError: unknown = null;
  // DM-PEER-PUBKEY-1：由本机 Worker A 服务端转发到收件人 Worker B /dm/inbox，
  // 浏览器不再直连对端 workers.dev（绕开网络阻断与 CORS）。
  try {
    await client.deliverDmEnvelope(recipientWorkerBUrl, signed);
  } catch (err) {
    if (err instanceof ApiError && err.code === 'DM_NONCE_REPLAY') {
      // 对端已入库 → 同 nonce 重放视为幂等成功
      outcome = 'sent';
    } else if (isUncertainDeliveryError(err)) {
      // 无响应/超时/5xx：结果未知，保留 pending 原信封待核对，不当成确定失败，也不重新签发。
      outcome = 'uncertain';
      causeError = err;
    } else {
      outcome = 'failed';
      causeError = err;
    }
  }
  let statusSyncPending = false;
  if (outcome === 'sent') {
    const patched = await patchOutboxStatusBestEffort(client, signed.message_id, 'sent');
    if (!patched) statusSyncPending = true;
  } else if (outcome === 'failed') {
    const patched = await patchOutboxStatusBestEffort(client, signed.message_id, 'failed');
    if (!patched) statusSyncPending = true;
  }
  const deliveryStatus =
    outcome === 'sent' ? 'sent' : outcome === 'failed' ? 'failed' : 'pending';
  const coreRecord: DmPlaintextRecord = {
    ...baseRecord,
    delivery_status: deliveryStatus,
    ...(outcome === 'uncertain' ? { delivery_uncertain: true } : {}),
  };
  // D-3：投递结果已确定/未知，状态回写或缓存异常都不能把主结果改写成另一种结果。
  const finalCacheOk = await saveDmPlaintextBestEffort(coreRecord);
  const secondaryErrors: readonly string[] = [
    ...(finalCacheOk ? [] : ['LOCAL_CACHE_WRITE_FAILED']),
    ...(statusSyncPending ? ['OUTBOX_STATUS_WRITE_FAILED'] : []),
  ];
  const finalRecord: DmPlaintextRecord = {
    ...coreRecord,
    ...(finalCacheOk ? {} : { local_cache_failed: true }),
    ...(statusSyncPending ? { status_sync_pending: true } : {}),
  };
  if (outcome === 'sent') return finalRecord;
  throw new DmDeliveryFailedError(finalRecord, causeError, {
    uncertain: outcome === 'uncertain',
    secondaryErrors,
  });
}

/**
 * MSG-FIX-2 / D：投递失败或结果未知时抛出；UI 用 `record` 上屏并通过 `message_id` 同信封重试。
 * `uncertain=true` 表示无响应/结果未知，须显示待核对；`secondaryErrors` 记录状态回写/缓存次错误。
 */
export class DmDeliveryFailedError extends Error {
  readonly code = 'DM_DELIVERY_FAILED';
  readonly record: DmPlaintextRecord;
  readonly causeError: unknown;
  readonly uncertain: boolean;
  readonly secondaryErrors: readonly string[];

  constructor(
    record: DmPlaintextRecord,
    causeError: unknown,
    opts?: { uncertain?: boolean; secondaryErrors?: readonly string[] },
  ) {
    const uncertain = opts?.uncertain === true;
    const msg = uncertain
      ? '网络异常，发送结果待核对；原信封已保留，请刷新确认后再决定是否操作'
      : causeError instanceof ApiError
        ? causeError.displayMessage
        : '投递失败，请稍后重试';
    super(msg);
    this.name = 'DmDeliveryFailedError';
    this.record = record;
    this.causeError = causeError;
    this.uncertain = uncertain;
    this.secondaryErrors = opts?.secondaryErrors ?? [];
  }
}

/** MSG-FIX-2/D：把出件箱行 + 本地明文合并成带投递态的记录（保留原明文/媒体与已确认终态）。 */
async function mergeOutboxPlaintextStatus(
  item: DmMessageItem,
  deliveryStatus: 'pending' | 'sent' | 'failed',
  extra?: Partial<DmPlaintextRecord>,
  fallback?: DmPlaintextRecord,
): Promise<DmPlaintextRecord> {
  const cached = await getDmPlaintext(item.message_id);
  const mergedStatus = mergeOutboxDeliveryStatus(
    cached?.delivery_status ?? fallback?.delivery_status,
    deliveryStatus,
  );
  const base = cached ?? fallback;
  if (base) {
    // D-1 存档失败重试：本地缓存还没写入时用页面持有的原始记录兜底，保住明文/图片/语音预览。
    return {
      ...base,
      message_id: item.message_id,
      conversation_id: item.conversation_id,
      peer_handle: item.peer_handle,
      direction: 'outbox',
      created_at: item.created_at,
      ...extra,
      delivery_status: mergedStatus,
      ...(mergedStatus === 'sent'
        ? { delivery_uncertain: false, status_sync_pending: false }
        : {}),
    };
  }
  return {
    message_id: item.message_id,
    conversation_id: item.conversation_id,
    peer_handle: item.peer_handle,
    direction: 'outbox',
    plaintext: '',
    created_at: item.created_at,
    delivery_status: mergedStatus,
    ...extra,
  };
}

/** D：同一消息 ID 的重试单飞，防止连续点击/并发调用重复投递同一信封。 */
const outboxRetryInFlight = new Map<string, Promise<DmPlaintextRecord>>();

/** MSG-FIX-2/D：重放本机已存的同一 signed envelope（同 message_id / nonce）。 */
export async function retryDmOutbox(input: {
  readonly client: WorkerAClient;
  readonly senderHandle: string;
  readonly senderWorkerBUrl: string;
  readonly messageId: string;
  /** 首次存档响应丢失时保存在页面内的原信封；用于先补存档再投递，同 ID 不重签。 */
  readonly envelope?: DmEnvelope;
  /** D-1：首次存档确认失败时页面持有的原始明文/媒体记录，补存档成功后回填本地缓存与发送端气泡。 */
  readonly localRecord?: DmPlaintextRecord;
}): Promise<DmPlaintextRecord> {
  const existing = outboxRetryInFlight.get(input.messageId);
  if (existing) return existing;
  const task = retryDmOutboxOnce(input);
  outboxRetryInFlight.set(input.messageId, task);
  try {
    return await task;
  } finally {
    outboxRetryInFlight.delete(input.messageId);
  }
}

async function retryDmOutboxOnce(input: {
  readonly client: WorkerAClient;
  readonly senderHandle: string;
  readonly senderWorkerBUrl: string;
  readonly messageId: string;
  readonly envelope?: DmEnvelope;
  readonly localRecord?: DmPlaintextRecord;
}): Promise<DmPlaintextRecord> {
  let item: DmMessageItem;
  try {
    item = await input.client.getDmOutboxMessage(input.messageId);
  } catch (getErr) {
    const rescueEnvelope = input.envelope;
    if (!rescueEnvelope || rescueEnvelope.message_id !== input.messageId) throw getErr;
    // 存档未确认：先补写原信封；仍失败则保留原 ID 让用户重试，不重新生成。
    const rescueRecord: DmPlaintextRecord = {
      ...(input.localRecord ?? {}),
      message_id: rescueEnvelope.message_id,
      conversation_id: rescueEnvelope.conversation_id,
      peer_handle: rescueEnvelope.recipient_handle,
      direction: 'outbox',
      plaintext: input.localRecord?.plaintext ?? '',
      created_at: rescueEnvelope.created_at,
      delivery_status: 'pending',
    };
    try {
      await input.client.saveDmOutbox(rescueEnvelope, { delivery_status: 'pending' });
    } catch (saveErr) {
      throw new DmArchiveFailedError(rescueRecord, rescueEnvelope, saveErr);
    }
    item = {
      message_id: rescueEnvelope.message_id,
      conversation_id: rescueEnvelope.conversation_id,
      direction: 'outbox',
      peer_handle: rescueEnvelope.recipient_handle,
      peer_worker_b_url: rescueEnvelope.send_ticket.recipient_worker_b_url,
      envelope: rescueEnvelope,
      created_at: rescueEnvelope.created_at,
      read_at: null,
      delivery_status: 'pending',
    };
  }
  const envelope = item.envelope;
  if (!envelope?.message_id) throw new Error('出件箱 envelope 无效');
  const peerUrl =
    item.peer_worker_b_url ||
    envelope.send_ticket?.recipient_worker_b_url ||
    '';
  if (!peerUrl) throw new Error('缺少对端节点地址，无法重试投递');
  const cachedBefore = await getDmPlaintext(item.message_id);
  const priorStatus = mergeOutboxDeliveryStatus(
    cachedBefore?.delivery_status,
    item.delivery_status,
  );
  // 已确认成功是终态：不再重投，也不被旧响应改回失败/待核对。
  if (priorStatus === 'sent') {
    const sent = await mergeOutboxPlaintextStatus(item, 'sent', undefined, input.localRecord);
    await saveDmPlaintextBestEffort(sent);
    return sent;
  }
  // 票据过期：停止自动重投，不延长有效期、不绕过收件端校验；由用户决定是否作为新消息发送。
  const exp = Number(envelope.send_ticket?.exp ?? 0);
  if (Number.isFinite(exp) && exp > 0 && exp <= Math.floor(Date.now() / 1000)) {
    const expiredRecord = await mergeOutboxPlaintextStatus(item, 'pending');
    throw new DmTicketExpiredError(expiredRecord, envelope);
  }

  const pendingPatchOk = await patchOutboxStatusBestEffort(
    input.client,
    envelope.message_id,
    'pending',
  );
  let outcome: 'sent' | 'failed' | 'uncertain' = 'sent';
  let causeError: unknown = null;
  try {
    await input.client.deliverDmEnvelope(peerUrl, envelope);
  } catch (err) {
    if (err instanceof ApiError && err.code === 'DM_NONCE_REPLAY') {
      outcome = 'sent';
    } else if (isUncertainDeliveryError(err)) {
      outcome = 'uncertain';
      causeError = err;
    } else {
      outcome = 'failed';
      causeError = err;
    }
  }
  let statusSyncPending = false;
  if (outcome === 'sent') {
    const patched = await patchOutboxStatusBestEffort(input.client, envelope.message_id, 'sent');
    if (!patched) statusSyncPending = true;
  } else if (outcome === 'failed') {
    const patched = await patchOutboxStatusBestEffort(input.client, envelope.message_id, 'failed');
    if (!patched) statusSyncPending = true;
  } else if (!pendingPatchOk) {
    statusSyncPending = true;
  }
  const deliveryStatus =
    outcome === 'sent' ? 'sent' : outcome === 'failed' ? 'failed' : 'pending';
  const coreRecord = await mergeOutboxPlaintextStatus(
    item,
    deliveryStatus,
    {
      ...(outcome === 'uncertain' ? { delivery_uncertain: true } : {}),
    },
    input.localRecord,
  );
  const finalCacheOk = await saveDmPlaintextBestEffort(coreRecord);
  const secondaryErrors: readonly string[] = [
    ...(finalCacheOk ? [] : ['LOCAL_CACHE_WRITE_FAILED']),
    ...(statusSyncPending ? ['OUTBOX_STATUS_WRITE_FAILED'] : []),
  ];
  const finalRecord: DmPlaintextRecord = {
    ...coreRecord,
    ...(finalCacheOk ? {} : { local_cache_failed: true }),
    ...(statusSyncPending ? { status_sync_pending: true } : {}),
  };
  if (outcome === 'sent') return finalRecord;
  throw new DmDeliveryFailedError(finalRecord, causeError, {
    uncertain: outcome === 'uncertain',
    secondaryErrors,
  });
}

export interface SendDmCallSignalInput {
  readonly client: WorkerAClient;
  /** 同 SendDmInput.api：不再用于投递。 */
  readonly api: WorkerBClient;
  readonly senderHandle: string;
  readonly senderWorkerBUrl: string;
  readonly recipientHandle: string;
  readonly recipientWorkerBUrl: string;
  readonly recipientDmPubkey: string;
  readonly passwordHash: string;
  readonly signal: CallSignalPayload;
}

/** M-RTC-1：发送通话信令（同 DM 投递链，不写入聊天气泡本地库）。 */
export async function sendDmCallSignal(input: SendDmCallSignalInput): Promise<void> {
  const {
    client,
    senderHandle,
    senderWorkerBUrl,
    recipientHandle,
    recipientWorkerBUrl,
    recipientDmPubkey,
    passwordHash,
    signal,
  } = input;
  void input.api; // MSG-FIX-1：投递不再使用调用方 api
  if (!isCallSignalPayload(signal)) throw new Error('无效的通话信令');
  if (!recipientDmPubkey) throw new Error('对方尚未配置私信公钥，无法呼叫');

  await ensureDmIdentity(client, passwordHash);
  const conversationId = await deriveConversationId(senderHandle, recipientHandle);
  const ticket = await client.issueDmSendTicket({
    recipient_handle: recipientHandle,
    recipient_worker_b_url: recipientWorkerBUrl,
  });

  const resolved = await resolveMessageKeyForSend(
    conversationId,
    recipientHandle,
    recipientDmPubkey,
    passwordHash,
    client,
  );
  const messageKey = resolved.messageKey;
  const ephemeralPub = resolved.ephemeralPub;
  const keyEpoch = resolved.epoch;

  const createdAt = new Date().toISOString();
  const messageId = newDmMessageId();
  const ciphertextPayload = serializeCallSignalPayload(signal);
  const unsigned: Omit<DmEnvelope, 'sig' | 'ciphertext'> = {
    v: 1,
    conversation_id: conversationId,
    message_id: messageId,
    sender_handle: senderHandle,
    sender_worker_b_url: senderWorkerBUrl,
    recipient_handle: recipientHandle,
    created_at: createdAt,
    nonce: randomDmNonceHex(16),
    key_epoch: keyEpoch,
    ephemeral_pubkey: ephemeralPub,
    aad_version: 1,
    send_ticket: ticket,
  };
  const ciphertext = await encryptDmPlaintext(ciphertextPayload, messageKey, unsigned);
  const signed = await client.signDmEnvelope({ ...unsigned, ciphertext });
  try {
    await client.deliverDmEnvelope(recipientWorkerBUrl, signed);
  } catch (err) {
    // 信令同样：对端已收视为成功；否则不落 outbox（通话态由 RTC 层处理）
    if (!(err instanceof ApiError && err.code === 'DM_NONCE_REPLAY')) {
      const msg = err instanceof ApiError ? err.displayMessage : '通话信令投递失败';
      throw new ApiError(0, { error_code: 'DM_DELIVERY_FAILED' }, msg);
    }
  }
  await client.saveDmOutbox(signed, { delivery_status: 'sent' });
}

export interface InboundCallSignal {
  readonly message_id: string;
  readonly peer_handle: string;
  readonly direction: 'inbox' | 'outbox';
  readonly signal: CallSignalPayload;
}

export interface SyncInboxResult {
  readonly failures: readonly DmItemFailure[];
  readonly items: readonly DmMessageItem[];
  readonly callSignals: readonly InboundCallSignal[];
  readonly expiredSignalIds: readonly string[];
  readonly processingFailed: boolean;
  readonly storageFull: boolean;
  readonly identityUnavailable: boolean;
  /** DM-RELIABILITY-B/C：首页响应是否还有更早页与下一页游标。 */
  readonly hasMore: boolean;
  readonly nextCursor: string | null;
  /** 收件箱中无法解密的未读消息数（对端仍用旧身份公钥/旧会话密钥时 > 0） */
  readonly undecryptableInboxCount: number;
  /** 无法解密的未读入站消息 ID（用于本次页面内隐藏提示） */
  readonly undecryptableInboxMessageIds: readonly string[];
}

/** 来电信号重放窗口：刷新/离线重开后，超过该时间的未读 invite 不再振铃。 */
const CALL_SIGNAL_REPLAY_MAX_AGE_MS = 2 * 60 * 1000;

/**
 * 多客户端 / 刷新后只收不发：本地 DM 身份可能还没 hydrate。
 * 不先恢复身份，`decryptDmMessageItem` 会抛「私信身份未初始化」，被下方
 * 单条 catch 静默吞掉 → 收件箱消息在 D1 里但 UI 永远不显示（两端不一致）。
 * 每个页面会话只尝试一次；失败留待下次轮询重试。
 */
let dmIdentityHydratedForSession = false;

async function ensureDmIdentityOnce(
  client: WorkerAClient,
  passwordHash: string,
): Promise<void> {
  if (dmIdentityHydratedForSession) return;
  try {
    await ensureDmIdentity(client, passwordHash);
    dmIdentityHydratedForSession = true;
  } catch {
    // 保持 false，下次轮询重试；解密单条失败仍由下方 catch 兜底
  }
}

/** 解密失败不再静默：只记录非敏感定位信息，便于多客户端排障。 */
function warnDmDecryptFailure(
  scope: 'inbox' | 'outbox',
  err: unknown,
): void {
  const reason = err instanceof Error ? err.name || 'Error' : typeof err;
  console.warn(
    `[dm] ${scope} decrypt failed reason=${reason}`,
  );
}

interface ProcessInboxOptions {
  readonly allowCallSignals: boolean;
  readonly cachePlaintext: boolean;
  readonly hydrateMedia: boolean;
  readonly isCurrent?: () => boolean;
}

interface ProcessInboxResult {
  readonly failures: readonly DmItemFailure[];
  readonly items: readonly DmMessageItem[];
  readonly callSignals: readonly InboundCallSignal[];
  readonly expiredSignalIds: readonly string[];
  readonly processingFailed: boolean;
  readonly storageFull: boolean;
  readonly identityUnavailable: boolean;
  readonly undecryptableInboxMessageIds: readonly string[];
  readonly cancelled: boolean;
}

async function recordSummarySafely(
  item: DmMessageItem,
  opts: { preview?: string; isCurrent?: () => boolean },
): Promise<void> {
  if (opts.isCurrent && !opts.isCurrent()) return;
  try {
    await recordDmMessageSummary({
      message_id: item.message_id,
      conversation_id: item.conversation_id,
      peer_handle: item.peer_handle,
      direction: item.direction,
      created_at: item.created_at,
      read_at: item.read_at,
      ...(opts.preview !== undefined ? { preview: opts.preview } : {}),
    });
  } catch {
    // 摘要写入失败（如存储配额）不阻断单条消息，也不影响后续页。
  }
}

async function processInboxItems(
  sourceItems: readonly DmMessageItem[],
  client: WorkerAClient,
  passwordHash: string,
  opts: ProcessInboxOptions,
): Promise<ProcessInboxResult> {
  const decrypted: DmMessageItem[] = [];
  const expiredSignalIds: string[] = [];
  let processingFailed = false;
  const failures: DmItemFailure[] = [];
  let storageFull = false;
  let identityUnavailable = false;
  const callSignals: InboundCallSignal[] = [];
  const undecryptableInboxMessageIds: string[] = [];
  const nowMs = Date.now();
  let cancelled = false;
  for (const item of sourceItems) {
    if (opts.isCurrent && !opts.isCurrent()) {
      cancelled = true;
      break;
    }
    try {
      // 刷新/轮询会反复读到最近 50 条；只有「本次同步前未读」的来电才应触发振铃，
      // 已读的旧 invite 不得重放，否则刷新页面会一直弹来电窗。
      const wasUnreadInbox = item.direction === 'inbox' && !item.read_at;
      const content = await decryptDmMessageItem(item, passwordHash, client, {
        hydrateMedia: opts.hydrateMedia,
        cachePlaintext: opts.cachePlaintext,
      });
      if (content.kind === 'call_signal') {
        // 未读 + 足够新才投递：页面离线很久后重开，不应被过期 invite 拉起振铃。
        const createdMs = Date.parse(item.created_at);
        const ageMs = Number.isFinite(createdMs) ? nowMs - createdMs : Number.POSITIVE_INFINITY;
        if (opts.allowCallSignals && wasUnreadInbox && ageMs <= CALL_SIGNAL_REPLAY_MAX_AGE_MS) {
          callSignals.push({
            message_id: item.message_id,
            peer_handle: item.peer_handle,
            direction: item.direction,
            signal: content.signal,
          });
        } else if (wasUnreadInbox) {
          expiredSignalIds.push(item.message_id);
        }
        continue;
      }
      await recordSummarySafely(item, { preview: content.text, isCurrent: opts.isCurrent });
      decrypted.push(item);
    } catch (err) {
      failures.push(dmFailure(item, err));
      if (!(err instanceof DmContentDecryptError)) {
        if (isQuotaExceeded(err)) storageFull = true;
        else if (err instanceof DmIdentityUnavailableError) identityUnavailable = true;
        else processingFailed = true;
        // 解密/缓存失败仍保留会话元数据，避免整段会话在列表消失。
        await recordSummarySafely(item, { isCurrent: opts.isCurrent });
        continue;
      }
      if (item.direction === 'inbox' && !item.read_at) {
        undecryptableInboxMessageIds.push(item.message_id);
      }
      warnDmDecryptFailure('inbox', err);
      await recordSummarySafely(item, { isCurrent: opts.isCurrent });
    }
  }
  return {
    items: decrypted,
    failures,
    callSignals,
    expiredSignalIds,
    processingFailed,
    storageFull,
    identityUnavailable,
    undecryptableInboxMessageIds,
    cancelled,
  };
}

interface DmSyncPosition {
  readonly created_at: string;
  readonly message_id: string;
}

/** 与 Worker A `ORDER BY created_at DESC, message_id DESC` 同序比较 */
function compareDmSyncPosition(a: DmSyncPosition, b: DmSyncPosition): number {
  if (a.created_at === b.created_at) return a.message_id.localeCompare(b.message_id);
  return a.created_at.localeCompare(b.created_at);
}

function newerDmSyncPosition(
  a: DmSyncPosition | null,
  b: DmSyncPosition | null,
): DmSyncPosition | null {
  if (!a) return b;
  if (!b) return a;
  return compareDmSyncPosition(a, b) >= 0 ? a : b;
}

function dmItemPosition(item: DmMessageItem): DmSyncPosition | null {
  if (typeof item?.created_at !== 'string' || !item.created_at) return null;
  if (typeof item?.message_id !== 'string' || !item.message_id) return null;
  return { created_at: item.created_at, message_id: item.message_id };
}

async function readInboxSyncState(): Promise<DmBackfillDirectionRecord | null> {
  try {
    return (await getDmBackfillState()).inbox;
  } catch {
    return null;
  }
}

async function writeInboxSyncState(inbox: DmBackfillDirectionRecord): Promise<void> {
  try {
    const state = await getDmBackfillState();
    state.inbox = inbox;
    await saveDmBackfillState(state);
  } catch {
    // 本地同步进度写失败不阻断本轮消息展示；下次轮询会重新追赶
  }
}

/** 每轮首屏之外最多补拉的页数，避免后台很久回来后一轮打满请求 */
const DM_INBOX_CATCHUP_MAX_EXTRA_PAGES = 4;

export async function syncInboxMessages(
  client: WorkerAClient,
  passwordHash: string,
): Promise<SyncInboxResult> {
  await ensureDmIdentityOnce(client, passwordHash);
  const data = await client.listDmInbox({ limit: 50 });
  const first = await processInboxItems(data.items, client, passwordHash, {
    allowCallSignals: true,
    cachePlaintext: true,
    hydrateMedia: false,
  });
  const failures = [...first.failures];

  let items: DmMessageItem[] = [...first.items];
  let callSignals: InboundCallSignal[] = [...first.callSignals];
  let expiredSignalIds: string[] = [...first.expiredSignalIds];
  let processingFailed = first.processingFailed;
  let storageFull = first.storageFull;
  let identityUnavailable = first.identityUnavailable;
  const undecryptableSet = new Set<string>(first.undecryptableInboxMessageIds);
  const mergeProcessed = (p: ProcessInboxResult): void => {
    failures.push(...p.failures);
    items = items.concat(p.items);
    callSignals = callSignals.concat(p.callSignals);
    expiredSignalIds = expiredSignalIds.concat(p.expiredSignalIds);
    processingFailed = processingFailed || p.processingFailed;
    storageFull = storageFull || p.storageFull;
    identityUnavailable = identityUnavailable || p.identityUnavailable;
    for (const id of p.undecryptableInboxMessageIds) undecryptableSet.add(id);
  };

  let firstNewest: DmSyncPosition | null = null;
  let firstOldest: DmSyncPosition | null = null;
  for (const item of data.items) {
    const pos = dmItemPosition(item);
    if (!pos) continue;
    if (!firstNewest || compareDmSyncPosition(pos, firstNewest) > 0) firstNewest = pos;
    if (!firstOldest || compareDmSyncPosition(pos, firstOldest) < 0) firstOldest = pos;
  }

  const state = await readInboxSyncState();
  if (state) {
    let boundary: DmSyncPosition | null = null;
    if (state.synced_head_created_at && state.synced_head_message_id) {
      boundary = {
        created_at: state.synced_head_created_at,
        message_id: state.synced_head_message_id,
      };
    }

    // 续追期间首页仍可展示新消息，但只提交本段起点，后来到达的消息留给下一段核对。
    const target: DmSyncPosition | null =
      state.catchup_cursor && state.catchup_target_created_at && state.catchup_target_message_id
        ? {
            created_at: state.catchup_target_created_at,
            message_id: state.catchup_target_message_id,
          }
        : firstNewest;

    let gapCursor = state.catchup_cursor;
    let gapActive = Boolean(gapCursor);
    if (
      !gapActive &&
      firstOldest &&
      data.has_more === true &&
      (boundary ? compareDmSyncPosition(firstOldest, boundary) > 0 : state.started && state.done)
    ) {
      // 初次加载交给历史回补；已完成但无边界（空箱或旧进度）须追到末页，不能以本轮缓存作边界。
      const cursor = typeof data.cursor === 'string' && data.cursor ? data.cursor : null;
      if (cursor) {
        gapActive = true;
        gapCursor = cursor;
      }
    }

    let reachedBoundary = !gapActive;
    if (gapActive && gapCursor) {
      let cursor: string | null = gapCursor;
      let pagesFetched = 0;
      while (cursor && pagesFetched < DM_INBOX_CATCHUP_MAX_EXTRA_PAGES) {
        const page: Awaited<ReturnType<WorkerAClient['listDmInbox']>> = await client.listDmInbox({
          limit: 50,
          cursor,
        });
        const step: DmListPageProgress<DmMessageItem> = advanceDmListPage<DmMessageItem>(page, cursor);
        pagesFetched += 1;
        mergeProcessed(
          await processInboxItems(step.items, client, passwordHash, {
            allowCallSignals: true,
            cachePlaintext: true,
            hydrateMedia: false,
          }),
        );
        let pageOldest: DmSyncPosition | null = null;
        for (const item of step.items) {
          const pos = dmItemPosition(item);
          if (!pos) continue;
          if (!pageOldest || compareDmSyncPosition(pos, pageOldest) < 0) pageOldest = pos;
        }
        if (step.discardedLegacyCursor) {
          reachedBoundary = true;
          cursor = null;
          break;
        }
        if (!step.hasMore) {
          reachedBoundary = true;
          cursor = null;
          break;
        }
        if (boundary && pageOldest && compareDmSyncPosition(pageOldest, boundary) <= 0) {
          reachedBoundary = true;
          cursor = null;
          break;
        }
        cursor = step.nextCursor;
      }
      gapCursor = reachedBoundary ? null : cursor;
    } else if (!gapActive) {
      reachedBoundary = true;
    }

    const nextState: DmBackfillDirectionRecord = { ...state };
    if (!gapActive || reachedBoundary) {
      const nextHead = newerDmSyncPosition(boundary, target);
      if (nextHead) {
        nextState.synced_head_created_at = nextHead.created_at;
        nextState.synced_head_message_id = nextHead.message_id;
      }
      nextState.catchup_cursor = null;
      nextState.catchup_target_created_at = null;
      nextState.catchup_target_message_id = null;
      await writeInboxSyncState(nextState);
    } else {
      nextState.catchup_cursor = gapCursor;
      nextState.catchup_target_created_at = target?.created_at ?? null;
      nextState.catchup_target_message_id = target?.message_id ?? null;
      await writeInboxSyncState(nextState);
    }
  }

  const hasMore = data.has_more === true;
  const nextCursor = hasMore && typeof data.cursor === 'string' ? data.cursor : null;
  const undecryptableInboxMessageIds = [...undecryptableSet];
  return {
    failures,
    items,
    callSignals,
    processingFailed,
    storageFull,
    identityUnavailable,
    expiredSignalIds,
    hasMore,
    nextCursor,
    undecryptableInboxCount: undecryptableInboxMessageIds.length,
    undecryptableInboxMessageIds,
  };
}

export interface SyncInboxBackfillPageResult extends SyncInboxResult {
  readonly cancelled: boolean;
  readonly discardedLegacyCursor: boolean;
}

/** C：按游标读取收件箱更早一页，元数据摘要照常更新；正文不落缓存、附件不预取。 */
export async function syncInboxBackfillPage(
  client: WorkerAClient,
  passwordHash: string,
  cursor: string | null,
  opts?: { isCurrent?: () => boolean },
): Promise<SyncInboxBackfillPageResult> {
  await ensureDmIdentityOnce(client, passwordHash);
  const page = await client.listDmInbox({ limit: 50, cursor: cursor ?? undefined });
  const step = advanceDmListPage(page, cursor);
  const processed = await processInboxItems(step.items, client, passwordHash, {
    allowCallSignals: false,
    cachePlaintext: false,
    hydrateMedia: false,
    isCurrent: opts?.isCurrent,
  });
  return {
    items: processed.items,
    failures: processed.failures,
    callSignals: processed.callSignals,
    processingFailed: processed.processingFailed,
    storageFull: processed.storageFull,
    identityUnavailable: processed.identityUnavailable,
    expiredSignalIds: processed.expiredSignalIds,
    hasMore: step.hasMore,
    nextCursor: step.nextCursor,
    undecryptableInboxCount: processed.undecryptableInboxMessageIds.length,
    undecryptableInboxMessageIds: processed.undecryptableInboxMessageIds,
    cancelled: processed.cancelled,
    discardedLegacyCursor: step.discardedLegacyCursor,
  };
}

export interface SyncOutboxResult {
  readonly items: readonly DmMessageItem[];
  readonly hasMore: boolean;
  readonly nextCursor: string | null;
}

export interface SyncOutboxBackfillPageResult extends SyncOutboxResult {
  readonly cancelled: boolean;
  readonly discardedLegacyCursor: boolean;
}

interface ProcessOutboxResult {
  readonly items: readonly DmMessageItem[];
  readonly cancelled: boolean;
}

async function processOutboxItems(
  sourceItems: readonly DmMessageItem[],
  client: WorkerAClient,
  passwordHash: string,
  opts: { cachePlaintext: boolean; hydrateMedia: boolean; isCurrent?: () => boolean },
): Promise<ProcessOutboxResult> {
  const decrypted: DmMessageItem[] = [];
  let cancelled = false;
  for (const item of sourceItems) {
    if (opts.isCurrent && !opts.isCurrent()) {
      cancelled = true;
      break;
    }
    try {
      const cached = await getDmPlaintext(item.message_id);
      if (!cached) {
        const content = await decryptDmMessageItem(item, passwordHash, client, {
          hydrateMedia: opts.hydrateMedia,
          cachePlaintext: opts.cachePlaintext,
        });
        if (content.kind === 'call_signal') continue;
        await recordSummarySafely(item, { preview: content.text, isCurrent: opts.isCurrent });
      } else {
        const mergedStatus = mergeOutboxDeliveryStatus(
          cached.delivery_status,
          item.delivery_status,
        );
        if (mergedStatus !== cached.delivery_status) {
          // 回灌投递态（不覆盖已确认 sent；旧 pending 不降级 failed）
          await saveDmPlaintext({ ...cached, delivery_status: mergedStatus });
        }
        await recordSummarySafely(item, { preview: cached.plaintext, isCurrent: opts.isCurrent });
      }
      decrypted.push(item);
    } catch (err) {
      warnDmDecryptFailure('outbox', err);
      await recordSummarySafely(item, { isCurrent: opts.isCurrent });
    }
  }
  return { items: decrypted, cancelled };
}

/**
 * MULTI-CLIENT-KEY-1：从本节点 D1 outbox 回灌“我发出的历史消息”。
 *
 * 本地明文只存 sessionStorage（登出/换客户端即清空），不回灌就会出现
 * “重新登录后自己发过的消息全没了”。出件箱 envelope 是本人用同一把会话钥
 * 加密的，`decryptDmMessageItem` 能从 D1 包裹恢复会话钥后解开。
 */
export async function syncOutboxMessages(
  client: WorkerAClient,
  passwordHash: string,
): Promise<SyncOutboxResult> {
  await ensureDmIdentityOnce(client, passwordHash);
  const data = await client.listDmOutbox({ limit: 50 });
  const processed = await processOutboxItems(data.items, client, passwordHash, {
    cachePlaintext: true,
    hydrateMedia: false,
  });
  const hasMore = data.has_more === true;
  const nextCursor = hasMore && typeof data.cursor === 'string' ? data.cursor : null;
  return { items: processed.items, hasMore, nextCursor };
}

/** C：按游标读取发件箱更早一页；同收件箱，元数据摘要独立于正文缓存。 */
export async function syncOutboxBackfillPage(
  client: WorkerAClient,
  passwordHash: string,
  cursor: string | null,
  opts?: { isCurrent?: () => boolean },
): Promise<SyncOutboxBackfillPageResult> {
  await ensureDmIdentityOnce(client, passwordHash);
  const page = await client.listDmOutbox({ limit: 50, cursor: cursor ?? undefined });
  const step = advanceDmListPage(page, cursor);
  const processed = await processOutboxItems(step.items, client, passwordHash, {
    cachePlaintext: false,
    hydrateMedia: false,
    isCurrent: opts?.isCurrent,
  });
  return {
    items: processed.items,
    hasMore: step.hasMore,
    nextCursor: step.nextCursor,
    cancelled: processed.cancelled,
    discardedLegacyCursor: step.discardedLegacyCursor,
  };
}

export async function buildConversationSummaries(): Promise<DmConversationSummary[]> {
  const map = new Map<string, DmConversationSummary>();
  // C：会话发现以轻量摘要为第一来源，即使正文缓存缺失仍能看到可恢复会话与未读数。
  try {
    const summaries = await listDmSummaryRecords();
    for (const s of summaries) {
      map.set(s.conversation_id, {
        conversation_id: s.conversation_id,
        peer_handle: s.peer_handle,
        last_message_at: s.last_message_at,
        last_preview: s.last_preview,
        unread_count: s.unread_message_ids.length,
      });
    }
  } catch {
    // 摘要不可读时退回明文缓存派生
  }
  // 合并本地明文（新发出但尚未经 outbox 回灌的消息也能立即出现）
  const rows = await listDmPlaintexts().catch(() => []);
  for (const row of rows) {
    const prev = map.get(row.conversation_id);
    const preview = row.plaintext.slice(0, 80) || dmMediaListPreview(row.media);
    if (!prev) {
      map.set(row.conversation_id, {
        conversation_id: row.conversation_id,
        peer_handle: row.peer_handle,
        last_message_at: row.created_at,
        last_preview: preview,
        unread_count: 0,
      });
    } else if (row.created_at > prev.last_message_at) {
      map.set(row.conversation_id, {
        ...prev,
        last_message_at: row.created_at,
        last_preview: preview,
      });
    } else if (
      row.created_at === prev.last_message_at &&
      prev.peer_handle === row.peer_handle &&
      !prev.last_preview &&
      preview
    ) {
      map.set(row.conversation_id, { ...prev, last_preview: preview });
    }
  }
  return [...map.values()].sort((a, b) => b.last_message_at.localeCompare(a.last_message_at));
}

export async function listPlaintextsForConversation(
  conversationId: string,
): Promise<DmPlaintextRecord[]> {
  const rows = await listDmPlaintexts();
  return rows
    .filter((r) => r.conversation_id === conversationId)
    .sort((a, b) => a.created_at.localeCompare(b.created_at));
}

/** M-RT-3：单条 send 失败时供 UI 重试；输入项必含方向 + 会话对方。 */
export interface RetryDmInput {
  readonly client: WorkerAClient;
  readonly api: WorkerBClient;
  readonly senderHandle: string;
  readonly senderWorkerBUrl: string;
  readonly recipientHandle: string;
  readonly recipientWorkerBUrl: string;
  readonly recipientDmPubkey: string;
  readonly passwordHash: string;
  readonly plaintext: string;
  readonly media?: DmMediaView | null;
  readonly voiceFile?: File | null;
  readonly voiceDurationMs?: number | null;
}

/**
 * M-RT-3：用同一会话密钥重新加密 + 复用 sendDmMessage 走原 send 链路。
 * 仅重发"我方"消息，因此 sender 永远是当前站主；不处理收到的他人消息。
 */
export async function retryDmMessage(input: RetryDmInput): Promise<DmPlaintextRecord> {
  const imageFile =
    input.media && input.media.mime.startsWith('image/') && input.media.object_url
      ? await fetchAsFile(input.media.object_url, input.media.mime, 'retry-image')
      : null;
  return sendDmMessage({
    client: input.client,
    api: input.api,
    senderHandle: input.senderHandle,
    senderWorkerBUrl: input.senderWorkerBUrl,
    recipientHandle: input.recipientHandle,
    recipientWorkerBUrl: input.recipientWorkerBUrl,
    recipientDmPubkey: input.recipientDmPubkey,
    plaintext: input.plaintext,
    passwordHash: input.passwordHash,
    imageFile: imageFile ?? undefined,
    voiceFile: input.voiceFile ?? undefined,
    voiceDurationMs: input.voiceDurationMs ?? undefined,
  });
}

async function fetchAsFile(url: string, mime: string, name: string): Promise<File | null> {
  try {
    const resp = await fetch(url);
    if (!resp.ok) return null;
    const blob = await resp.blob();
    if (!blob || blob.size === 0) return null;
    return new File([blob], name, { type: mime || blob.type || 'application/octet-stream' });
  } catch {
    return null;
  }
}

/**
 * M-RT-3 / E：游标分页 — 收/发两侧分别处于 未开始 / 带游标继续 / 已结束。
 * 已结束侧不再发请求；任一侧仍可继续时整体 hasMore=true。结束侧在游标中留空。
 */
async function fetchHistoryPage(
  client: WorkerAClient,
  conversationId: string,
  cursor: string | null,
): Promise<{ items: readonly DmMessageItem[]; nextCursor: string | null; scoped: boolean }> {
  // 新路由只拉当前会话。仅旧节点首页 404 回退，后续组合游标始终沿用旧协议。
  if (client.listDmConversation && !cursor?.includes('~')) {
    try {
      const page = await client.listDmConversation(conversationId, { limit: 30, cursor: cursor ?? undefined });
      const step = advanceDmListPage(page, cursor);
      return { items: step.items, nextCursor: step.nextCursor, scoped: true };
    } catch (err) {
      if (cursor || !(err instanceof ApiError) || err.status !== 404) throw err;
    }
  }
  const state = parseDmHistoryCursor(cursor);

  const fetchSide = async (
    side: 'inbox' | 'outbox',
    sideState: DmHistorySideState,
  ): Promise<{ items: readonly DmMessageItem[]; next: DmHistorySideState }> => {
    if (sideState.status === 'done') {
      // 结束侧不再请求（旧组合游标每轮都探测两侧会重复读约一倍请求）。
      return { items: [], next: sideState };
    }
    const useCursor = sideState.status === 'continuing' ? sideState.cursor : undefined;
    const page =
      side === 'inbox'
        ? await client.listDmInbox({ limit: 50, cursor: useCursor })
        : await client.listDmOutbox({ limit: 50, cursor: useCursor });
    const step = advanceDmListPage(page, useCursor ?? null);
    return {
      items: step.items,
      next:
        step.hasMore && step.nextCursor
          ? { status: 'continuing', cursor: step.nextCursor }
          : { status: 'done' },
    };
  };

  const inboxResult = await fetchSide('inbox', state.inbox);
  const outboxResult = await fetchSide('outbox', state.outbox);
  return {
    scoped: false,
    items: [...inboxResult.items, ...outboxResult.items],
    nextCursor: serializeDmHistoryCursor({ inbox: inboxResult.next, outbox: outboxResult.next }),
  };
}

export async function loadOlderDmMessages(
  client: WorkerAClient,
  passwordHash: string,
  conversationId: string,
  cursor: string | null,
  isCurrent: () => boolean = () => true,
) {
  const { items, nextCursor, scoped } = await fetchHistoryPage(client, conversationId, cursor);
  const failures: DmItemFailure[] = [];
  const out: DmPlaintextRecord[] = [];
  for (const item of items) {
    if (!isCurrent()) break;
    if (item.conversation_id !== conversationId) continue;
    try {
      // 正文先返回，附件由可见气泡加载，不阻塞同页其他文字。
      await decryptDmMessageItem(item, passwordHash, client, { hydrateMedia: false });
      const cached = await getDmPlaintext(item.message_id);
      if (cached) {
        await recordSummarySafely(item, { preview: cached.plaintext });
        out.push({ ...cached, unread: item.direction === 'inbox' && !item.read_at });
      }
    } catch (err) {
      failures.push({ ...dmFailure(item, err), ...(cursor ? { historyCursor: cursor } : {}) });
      // 单条解密失败不阻断整页加载；会话摘要仍记录元数据
      await recordSummarySafely(item, {});
    }
  }
  return {
    scoped,
    failures,
    items: out
      .filter((row, index, rows) => rows.findIndex((r) => r.message_id === row.message_id) === index)
      .sort((a, b) =>
        a.created_at === b.created_at
          ? a.message_id.localeCompare(b.message_id)
          : a.created_at.localeCompare(b.created_at),
      ),
    nextCursor,
    hasMore: nextCursor !== null,
  };
}

export async function deleteLocalConversation(conversationId: string): Promise<void> {
  await deleteDmPlaintextByConversation(conversationId);
  await deleteDmSessionKeysByConversation(conversationId);
  await deleteDmSummary(conversationId);
}
