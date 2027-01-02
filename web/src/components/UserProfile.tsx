/** @jsxImportSource preact */
/**
 * USER-PROFILE-1：好友（关注对象）主页 /user/?node=<node_url>&handle=<handle 可选>。
 *
 * - 仅站主登录态可访问（Layout + SiteAuthGate 门禁）。
 * - 资料来自本节点 Worker A `GET /api/follows` 缓存（handle / display_name / avatar_key）。
 * - 动态来自本节点 Worker B `GET /feed` 关注流缓存，按 node_url 过滤（最多翻 3 页 / 50 条一页），
 *   不新增后端端点、不直连好友节点、不产生新 D1/KV 写入。
 */
import type { VNode } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { ArrowLeft, RefreshCw } from 'lucide-preact';
import { PostCard } from './PostCard';
import { MediaImage } from './MediaImage';
import { FriendRequestButton, type FriendRelation } from './FriendRequestButton';
import { QRCodeBadge } from './QRCodeBadge';
import { createWorkerAClient, type FollowItem } from '../lib/workerA';
import { createWorkerBClient, type FeedItem } from '../lib/api';
import { ApiError, getErrorMessage } from '../lib/errors';
import { getOwnerJwt } from '../lib/auth';
import { buildAddFriendUri } from '../lib/hailuoUri';
import { showToast } from '../lib/toast';
import {
  ownerBaseUrl,
  ownerCredentialsReady,
  ownerJwt,
  useOwnerCredentials,
} from '../lib/useOwnerCredentials';
import {
  resolvePublicWorkerBBaseUrlSync,
  resolveWorkerBBaseUrlSync,
} from '../lib/deployEnv';
import { buildWorkerBImageUrl } from '../lib/mediaUrls';
import { buildPostDetailHref } from '../lib/postDetailUrl';
import { formatPublicHandleDisplay } from '../lib/handleDisplay';
import { initLanguage, t } from '../lib/i18n';

interface UserQuery {
  readonly node: string;
  readonly handle: string;
}

interface ProfileView {
  readonly nodeUrl: string;
  readonly handle: string;
  readonly displayName: string;
  readonly avatarUrl: string;
  readonly pubkey: string;
  readonly followed: boolean;
}

const FEED_PAGE_LIMIT = 50;
const FEED_MAX_PAGES = 3;
const POSTS_MAX = 20;

function normalizeNodeUrl(url: string): string {
  return url.trim().replace(/\/+$/, '').toLowerCase();
}

function deriveHandle(url: string): string {
  try {
    const host = new URL(url).host.replace(/^www\./, '');
    return (host.split('.')[0] ?? host).slice(0, 16);
  } catch {
    return url.slice(0, 16);
  }
}

function avatarHue(url: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < url.length; i++) {
    h ^= url.charCodeAt(i);
    h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0;
  }
  return h % 360;
}

function avatarLetter(name: string): string {
  const c = name.trim().charAt(0);
  return c ? c.toUpperCase() : '?';
}

function matchesNode(candidate: string, nodeSet: ReadonlySet<string>): boolean {
  const normalized = normalizeNodeUrl(candidate);
  return normalized.length > 0 && nodeSet.has(normalized);
}

export function UserProfile(): VNode {
  const [query, setQuery] = useState<UserQuery | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [status, setStatus] = useState<'loading' | 'error' | 'ready'>('loading');
  const [error, setError] = useState('');
  const [profile, setProfile] = useState<ProfileView | null>(null);
  const [posts, setPosts] = useState<readonly FeedItem[]>([]);
  const [postsLoading, setPostsLoading] = useState(false);
  const [postsError, setPostsError] = useState('');
  const [bio, setBio] = useState('');
  const [relation, setRelation] = useState<FriendRelation>('following');
  const [qrVisible, setQrVisible] = useState(false);

  const credReady = ownerCredentialsReady.value;
  const baseUrl = ownerBaseUrl.value;
  const jwt = ownerJwt.value;
  useOwnerCredentials();

  useEffect(() => {
    initLanguage();
    const params = new URLSearchParams(window.location.search);
    setQuery({
      node: (params.get('node') ?? '').trim(),
      handle: (params.get('handle') ?? '').trim().replace(/^@+/, ''),
    });
  }, []);

  useEffect(() => {
    if (!query || !credReady) return;
    if (!baseUrl || !jwt) {
      setStatus('error');
      setError(t('userProfileNotFound'));
      return;
    }
    if (!query.node && !query.handle) {
      setStatus('error');
      setError(t('userProfileNotFound'));
      return;
    }
    let cancelled = false;
    setStatus('loading');
    setError('');
    setPosts([]);
    setPostsError('');
    setBio('');
    setRelation('following');
    setQrVisible(false);
    void (async () => {
      try {
        const client = createWorkerAClient({
          baseUrl,
          getJwt: () => getOwnerJwt(),
        });
        let follow: FollowItem | undefined;
        try {
          const list = await client.listFollows();
          const qNode = normalizeNodeUrl(query.node);
          const qHandle = query.handle.toLowerCase();
          follow = list.items.find((f) => {
            if (qNode) {
              const candidates = [f.node_url, f.worker_b_url]
                .map((v) => normalizeNodeUrl(v ?? ''))
                .filter((v) => v.length > 0);
              if (candidates.includes(qNode)) return true;
            }
            if (qHandle && (f.handle ?? '').toLowerCase() === qHandle) return true;
            return false;
          });
        } catch {
          // 关注列表读取失败时仍用 query 中的 node/handle 展示基础信息
        }
        const nodeUrl = (follow?.worker_b_url || follow?.node_url || query.node || '').trim();
        const handle = (follow?.handle || query.handle || '').trim();
        if (!nodeUrl && !handle) {
          if (!cancelled) {
            setStatus('error');
            setError(t('userProfileNotFound'));
          }
          return;
        }
        const displayName = (follow?.display_name || '').trim() || (handle ? formatPublicHandleDisplay(handle) : '') || deriveHandle(nodeUrl);
        const avatarUrl =
          follow?.avatar_key && nodeUrl
            ? buildWorkerBImageUrl(nodeUrl, follow.avatar_key)
            : '';
        const view: ProfileView = {
          nodeUrl,
          handle,
          displayName,
          avatarUrl,
          pubkey: (follow?.pubkey ?? '').trim(),
          followed: Boolean(follow),
        };
        if (cancelled) return;
        setProfile(view);
        setStatus('ready');

        // 好友关系（用于加好友按钮状态）：已是好友 / 已发请求 / 收到请求 / 仅关注
        void (async () => {
          const candidates = new Set(
            [query.node, follow?.node_url, follow?.worker_b_url, nodeUrl]
              .map((v) => normalizeNodeUrl(v ?? ''))
              .filter((v) => v.length > 0),
          );
          try {
            const mutual = await client.listMutualFollows();
            if ((mutual.items ?? []).some((it) => candidates.has(normalizeNodeUrl(it.node_url)))) {
              if (!cancelled) setRelation('friends');
              return;
            }
          } catch {
            // fail-soft
          }
          try {
            const outgoing = await client.listFriendRequests({
              direction: 'outgoing',
              status: 'pending',
              limit: 50,
            });
            if ((outgoing.items ?? []).some((it) => candidates.has(normalizeNodeUrl(it.target_node_url)))) {
              if (!cancelled) setRelation('outgoing_pending');
              return;
            }
          } catch {
            // fail-soft
          }
          try {
            const incoming = await client.listFriendRequests({
              direction: 'incoming',
              status: 'pending',
              limit: 50,
            });
            if ((incoming.items ?? []).some((it) => candidates.has(normalizeNodeUrl(it.origin_node_url)))) {
              if (!cancelled) setRelation('incoming_pending');
            }
          } catch {
            // fail-soft
          }
        })();

        // 资料介绍：读好友节点公开档案 /users/:handle（public-read 可直接读；
        // 对方保护档或网络不可达时静默留空，不影响页面其余内容）
        if (handle && nodeUrl) {
          void (async () => {
            try {
              const remoteClient = createWorkerBClient({
                baseUrl: nodeUrl,
                followerNodeUrl: window.location.origin,
              });
              const pub = await remoteClient.getUserByHandle(handle);
              if (!cancelled && typeof pub.bio === 'string' && pub.bio.trim()) {
                setBio(pub.bio.trim());
              }
            } catch {
              // 忽略：无公开资料时显示「还没有填写资料介绍」
            }
          })();
        }

        // 关注流缓存按作者节点过滤（不新增端点；最多 3 页 150 条）
        setPostsLoading(true);
        try {
          const workerB = resolveWorkerBBaseUrlSync();
          if (!workerB) {
            setPostsError(t('userProfilePostsLoadFailed'));
            return;
          }
          const nodeSet = new Set(
            [query.node, follow?.node_url, follow?.worker_b_url, nodeUrl]
              .map((v) => normalizeNodeUrl(v ?? ''))
              .filter((v) => v.length > 0),
          );
          const bClient = createWorkerBClient({
            baseUrl: workerB,
            followerNodeUrl: resolvePublicWorkerBBaseUrlSync() || window.location.origin,
          });
          const collected: FeedItem[] = [];
          let cursor: string | null = null;
          for (let page = 0; page < FEED_MAX_PAGES && collected.length < POSTS_MAX; page += 1) {
            const data = await bClient.getFeed({
              limit: FEED_PAGE_LIMIT,
              ...(cursor ? { cursor } : {}),
            });
            for (const item of data.items) {
              if (item.source_type === 'official') continue;
              if (matchesNode(item.node_url, nodeSet) && collected.length < POSTS_MAX) {
                collected.push(item);
              }
            }
            if (!data.has_more || !data.cursor) break;
            cursor = data.cursor;
          }
          if (!cancelled) setPosts(collected);
        } catch (err) {
          if (!cancelled) {
            setPostsError(
              err instanceof ApiError
                ? getErrorMessage(err.body, t('userProfilePostsLoadFailed'))
                : t('userProfilePostsLoadFailed'),
            );
          }
        } finally {
          if (!cancelled) setPostsLoading(false);
        }
      } catch (err) {
        if (cancelled) return;
        setStatus('error');
        setError(
          err instanceof ApiError
            ? getErrorMessage(err.body, t('userProfileLoadFailed'))
            : t('userProfileLoadFailed'),
        );
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [query, credReady, baseUrl, jwt, reloadKey]);

  const addFriendUri =
    profile && profile.handle && profile.nodeUrl
      ? buildAddFriendUri({
          handle: profile.handle,
          node: profile.nodeUrl,
          ...(profile.displayName ? { display_name: profile.displayName } : {}),
        })
      : '';

  function goBack(): void {
    if (typeof window === 'undefined') return;
    if (window.history.length > 1) {
      window.history.back();
    } else {
      window.location.href = '/';
    }
  }

  async function copyAddFriendLink(): Promise<void> {
    if (!addFriendUri) return;
    try {
      await navigator.clipboard.writeText(addFriendUri);
      showToast(t('userProfileLinkCopied'));
    } catch {
      showToast(t('userProfileCopyFailed'), 'error');
    }
  }

  return (
    <div class="pb-10">
      <div class="sticky top-0 z-10 flex items-center gap-3 border-b border-[#eff3f4] bg-white/85 px-4 py-2 backdrop-blur dark:border-[#2f3336] dark:bg-black/85">
        <button
          type="button"
          onClick={goBack}
          class="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-zinc-800 transition hover:bg-zinc-100 dark:text-zinc-100 dark:hover:bg-white/[0.08]"
          aria-label={t('userProfileBack')}
          title={t('userProfileBack')}
        >
          <ArrowLeft size={20} aria-hidden="true" />
        </button>
        <h1 class="min-w-0 flex-1 truncate text-[19px] font-extrabold text-zinc-950 dark:text-zinc-50">
          {t('userProfileTitle')}
        </h1>
      </div>

      {status === 'loading' && (
        <div class="px-4 py-8 sm:px-6" aria-busy="true" aria-label={t('userProfileLoading')}>
          <div class="flex items-center gap-3">
            <div class="h-16 w-16 animate-pulse rounded-full bg-zinc-200 dark:bg-zinc-800" />
            <div class="flex-1">
              <div class="h-4 w-36 animate-pulse rounded bg-zinc-200 dark:bg-zinc-800" />
              <div class="mt-2 h-3 w-24 animate-pulse rounded bg-zinc-200 dark:bg-zinc-800" />
            </div>
          </div>
          <div class="mt-6 h-20 animate-pulse rounded-2xl bg-zinc-100 dark:bg-zinc-900" />
        </div>
      )}

      {status === 'error' && (
        <section class="px-4 py-8 text-center sm:px-6" role="alert">
          <p class="text-sm text-zinc-600 dark:text-zinc-300">
            {error || t('userProfileLoadFailed')}
          </p>
          <div class="mt-4 flex items-center justify-center gap-2">
            <button
              type="button"
              onClick={() => setReloadKey((k) => k + 1)}
              class="inline-flex items-center gap-1.5 rounded-full bg-accent-strong px-4 py-1.5 text-sm font-semibold text-accent-contrast transition hover:bg-accent-strong-hover"
            >
              <RefreshCw size={14} aria-hidden="true" />
              {t('userProfileRetry')}
            </button>
            <button
              type="button"
              onClick={goBack}
              class="rounded-full border border-zinc-200 px-4 py-1.5 text-sm font-medium text-zinc-700 transition hover:bg-zinc-50 dark:border-zinc-700 dark:text-zinc-200 dark:hover:bg-zinc-800"
            >
              {t('userProfileBack')}
            </button>
          </div>
        </section>
      )}

      {status === 'ready' && profile && (
        <>
          <section class="border-b border-[#eff3f4] px-4 py-5 sm:px-6 dark:border-[#2f3336]">
            <div class="flex items-start gap-3">
              {profile.avatarUrl ? (
                <MediaImage
                  src={profile.avatarUrl}
                  alt=""
                  loading="lazy"
                  class="h-16 w-16 shrink-0 rounded-full object-cover ring-1 ring-zinc-200 dark:ring-zinc-700"
                  ariaHidden
                />
              ) : (
                <div
                  class="flex h-16 w-16 shrink-0 select-none items-center justify-center rounded-full text-2xl font-bold text-white ring-1 ring-black/5 dark:ring-white/10"
                  style={`background-color: hsl(${avatarHue(profile.nodeUrl || profile.handle)}, 54%, 48%)`}
                  aria-hidden="true"
                >
                  {avatarLetter(profile.displayName)}
                </div>
              )}
              <div class="min-w-0 flex-1">
                <div class="flex flex-wrap items-center gap-1.5">
                  <h2 class="truncate text-xl font-extrabold text-zinc-950 dark:text-zinc-50">
                    {profile.displayName}
                  </h2>
                  {profile.followed && (
                    <span class="shrink-0 rounded-full bg-sky-50 px-2 py-0.5 text-[11px] font-semibold text-sky-700 dark:bg-sky-500/10 dark:text-sky-300">
                      {t('userProfileFollowingBadge')}
                    </span>
                  )}
                </div>
                {profile.handle && (
                  <p class="mt-0.5 truncate text-sm text-zinc-500 dark:text-zinc-400">
                    {formatPublicHandleDisplay(profile.handle)}
                  </p>
                )}
              </div>
            </div>

            {(profile.handle || profile.nodeUrl) && (
              <div class="mt-4 flex flex-wrap items-center gap-2">
                {profile.handle && profile.nodeUrl && (
                  <FriendRequestButton
                    target_node_url={profile.nodeUrl}
                    target_handle={profile.handle}
                    display_name={profile.displayName}
                    relation={relation}
                    onChanged={(next) => setRelation(next)}
                  />
                )}
              </div>
            )}

            <div class="mt-4 rounded-xl border border-[#eff3f4] bg-zinc-50/60 p-3 dark:border-[#2f3336] dark:bg-white/[0.02]">
              <h3 class="text-xs font-semibold uppercase tracking-wide text-zinc-500 dark:text-zinc-400">
                {t('userProfileBioTitle')}
              </h3>
              <p class="mt-1.5 whitespace-pre-wrap break-words text-sm leading-6 text-zinc-800 dark:text-zinc-200">
                {bio || t('userProfileNoBio')}
              </p>
            </div>

            {addFriendUri && (
              <div class="mt-3 rounded-xl border border-[#eff3f4] bg-zinc-50/60 p-3 dark:border-[#2f3336] dark:bg-white/[0.02]">
                <h3 class="text-sm font-semibold text-zinc-900 dark:text-zinc-50">
                  {t('userProfileShareTitle')}
                </h3>
                <p class="mt-1 text-xs leading-5 text-zinc-500 dark:text-zinc-400">
                  {t('userProfileShareHint', undefined, { name: profile.displayName })}
                </p>
                <div class="mt-3 flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => void copyAddFriendLink()}
                    class="rounded-full border border-zinc-200 bg-white px-3 py-1.5 text-xs font-medium text-zinc-700 transition hover:bg-zinc-50 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200 dark:hover:bg-zinc-800"
                  >
                    {t('userProfileCopyLink')}
                  </button>
                  <button
                    type="button"
                    onClick={() => setQrVisible((v) => !v)}
                    class="rounded-full border border-zinc-200 bg-white px-3 py-1.5 text-xs font-medium text-zinc-700 transition hover:bg-zinc-50 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200 dark:hover:bg-zinc-800"
                  >
                    {qrVisible ? t('userProfileQrHide') : t('userProfileQrShow')}
                  </button>
                </div>
                {qrVisible && (
                  <div class="mt-3 flex flex-col gap-3 sm:flex-row sm:items-start">
                    <QRCodeBadge value={addFriendUri} label={t('friendQrShare')} />
                    <p class="min-w-0 flex-1 break-all rounded-lg bg-white px-2 py-1.5 text-xs text-zinc-600 ring-1 ring-zinc-200 dark:bg-zinc-950 dark:text-zinc-300 dark:ring-zinc-700">
                      {addFriendUri}
                    </p>
                  </div>
                )}
              </div>
            )}
          </section>

          <section>
            <h2 class="border-b border-[#eff3f4] px-4 py-2.5 text-sm font-semibold text-zinc-700 sm:px-6 dark:border-[#2f3336] dark:text-zinc-300">
              {t('userProfilePostsTitle')}
            </h2>
            {postsLoading && (
              <ul aria-busy="true" aria-label={t('userProfilePostsLoading')}>
                {[0, 1, 2].map((i) => (
                  <li
                    key={i}
                    class="h-24 animate-pulse border-b border-[#eff3f4] bg-zinc-50/50 dark:border-[#2f3336] dark:bg-zinc-900/40"
                  />
                ))}
              </ul>
            )}
            {!postsLoading && postsError && (
              <p class="px-4 py-6 text-center text-sm text-zinc-500 sm:px-6 dark:text-zinc-400" role="alert">
                {postsError}
              </p>
            )}
            {!postsLoading && !postsError && posts.length === 0 && (
              <p class="px-4 py-6 text-center text-sm text-zinc-500 sm:px-6 dark:text-zinc-400">
                {t('userProfilePostsEmpty')}
              </p>
            )}
            {!postsLoading && posts.length > 0 && (
              <ul>
                {posts.map((item) => (
                  <li key={`${item.node_url}::${item.post_id}`}>
                    <PostCard
                      item={item}
                      authorHandle={profile.handle || item.author_handle}
                      authorDisplayName={profile.displayName || item.author_display_name}
                      authorAvatarUrl={profile.avatarUrl || undefined}
                      authorEmailVerified={item.author_email_verified === true}
                      postHref={
                        item.source_type === 'official'
                          ? undefined
                          : buildPostDetailHref(item.node_url, item.post_id)
                      }
                    />
                  </li>
                ))}
              </ul>
            )}
          </section>
        </>
      )}
    </div>
  );
}
