/** @jsxImportSource preact */
/**
 * POST-DETAIL-1：单帖详情页（/post/?id=<post_id>&node=<node_url 可选>）。
 *
 * - 本节点帖：Worker B GET /posts/:id（读现有单帖 KV 缓存）；读不到时若已登录
 *   Worker A，回落 getMyPosts 翻页查找（覆盖保护档站主本节点帖）。
 * - 远端帖：复用 Worker B GET /repost-origin 的服务端跨节点单帖代理（节点白名单 +
 *   对端粉丝 Token 重试都在 Worker A 内完成，浏览器不直连远端 Worker B）。
 * - 不新增 Worker / D1 / KV / API，只按需读单帖。
 */
import type { VNode } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { ArrowLeft, Link2, RefreshCw } from 'lucide-preact';
import { PostCard } from './PostCard';
import {
  createWorkerBClient,
  type FeedItem,
  type PostItem,
} from '../lib/api';
import { ApiError, getErrorMessage } from '../lib/errors';
import { createWorkerAClient, type LocalPost } from '../lib/workerA';
import { getOwnerJwt, getWorkerAUrl } from '../lib/auth';
import { loadOwnerProfile, ownerProfile } from '../lib/ownerProfile';
import {
  resolvePublicWorkerBBaseUrlSync,
  resolveWorkerBBaseUrlSync,
} from '../lib/deployEnv';
import { buildWorkerBImageUrl, mapImageKeysToUrls } from '../lib/mediaUrls';
import { buildPostDetailHref } from '../lib/postDetailUrl';
import { showToast } from '../lib/toast';
import { initLanguage, t } from '../lib/i18n';

interface DetailQuery {
  readonly id: string;
  readonly node: string;
}

type DetailStatus =
  | { readonly kind: 'loading' }
  | { readonly kind: 'error'; readonly message: string; readonly loginRequired?: boolean }
  | { readonly kind: 'ready'; readonly item: FeedItem; readonly isLocal: boolean };

function normalizeNodeUrl(url: string): string {
  return url.trim().replace(/\/+$/, '');
}

function postItemToFeedItem(p: PostItem, fallbackNodeUrl: string): FeedItem {
  return {
    id: p.id,
    node_url: p.node_url ?? fallbackNodeUrl,
    post_id: p.post_id ?? p.id,
    source_type: p.source_type,
    author_handle: p.author_handle,
    author_display_name: p.author_display_name,
    author_email_verified: p.author_email_verified,
    content: p.content,
    sig: p.sig,
    image_urls: p.image_urls,
    video_urls: p.video_urls ?? [],
    created_at: p.created_at,
    post_kind: p.post_kind,
    repost_of: p.repost_of,
    link_preview: p.link_preview ?? null,
  };
}

function localPostToFeedItem(
  post: LocalPost,
  nodeUrl: string,
  imageBaseUrl: string,
): FeedItem {
  return {
    id: post.id,
    node_url: nodeUrl,
    post_id: post.id,
    content: post.content,
    sig: post.sig,
    image_urls: mapImageKeysToUrls(imageBaseUrl, post.image_keys),
    video_urls: mapImageKeysToUrls(imageBaseUrl, post.video_keys ?? []),
    created_at: post.created_at,
    post_kind: post.post_kind,
    repost_of: post.repost_of,
    link_preview: post.link_preview ?? null,
  };
}

/** 保护档/缓存未命中时，用 Worker A JWT 翻页找本人单帖（最多 3 页）。 */
async function loadLocalPostViaWorkerA(
  id: string,
  publicNodeUrl: string,
  imageBaseUrl: string,
): Promise<FeedItem | null> {
  const workerAUrl = getWorkerAUrl();
  if (!workerAUrl || !getOwnerJwt()) return null;
  const client = createWorkerAClient({ baseUrl: workerAUrl, getJwt: () => getOwnerJwt() });
  let before: string | undefined;
  for (let page = 0; page < 3; page += 1) {
    const data = await client.getMyPosts(before ? { before } : undefined);
    const hit = data.items.find((p) => p.id === id);
    if (hit) return localPostToFeedItem(hit, publicNodeUrl, imageBaseUrl);
    if (!data.next_cursor) break;
    before = data.next_cursor;
  }
  return null;
}

export function PostDetail(): VNode {
  const [query, setQuery] = useState<DetailQuery | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [status, setStatus] = useState<DetailStatus>({ kind: 'loading' });
  /** PUBLIC-SHARE-1：未登录站主的公开分享访客（只读、走无 Token 公开读取，仅 public-read 模式可读） */
  const [isGuest, setIsGuest] = useState(false);

  useEffect(() => {
    initLanguage();
    const params = new URLSearchParams(window.location.search);
    setQuery({
      id: (params.get('id') ?? '').trim(),
      node: (params.get('node') ?? '').trim(),
    });
  }, []);

  useEffect(() => {
    if (!query) return;
    if (!query.id) {
      setStatus({ kind: 'error', message: t('postDetailInvalidLink') });
      return;
    }
    let cancelled = false;
    setStatus({ kind: 'loading' });
    const guest = !getOwnerJwt();
    setIsGuest(guest);
    void (async () => {
      try {
        const workerB = resolveWorkerBBaseUrlSync();
        if (!workerB) {
          setStatus({ kind: 'error', message: t('feedWorkerBMissingTitle') });
          return;
        }
        const profile = guest ? null : await loadOwnerProfile().catch(() => null);
        const publicNode =
          resolvePublicWorkerBBaseUrlSync(profile?.worker_b_url) || workerB;
        const localNode =
          !query.node ||
          normalizeNodeUrl(query.node) === normalizeNodeUrl(publicNode) ||
          normalizeNodeUrl(query.node) === normalizeNodeUrl(workerB);
        const client = createWorkerBClient({
          baseUrl: workerB,
          followerNodeUrl: window.location.origin,
        });

        let item: FeedItem;
        if (guest) {
          // 匿名公开分享：不带 Authorization、不申请粉丝 Token；只有站点读帖档为
          // public-read 时 Worker B 才会放行，其它模式返回 401/403 并引导登录。
          if (localNode) {
            const post = await client.getPostByIdPublic(query.id);
            item = postItemToFeedItem(post, publicNode);
          } else {
            const post = await client.getRepostOriginPublic(query.node, query.id);
            item = postItemToFeedItem(
              { ...post, node_url: post.node_url ?? query.node },
              query.node,
            );
          }
        } else if (localNode) {
          try {
            const post = await client.getPostById(query.id);
            item = postItemToFeedItem(post, publicNode);
          } catch (err) {
            const fallback = await loadLocalPostViaWorkerA(
              query.id,
              publicNode,
              publicNode,
            ).catch(() => null);
            if (!fallback) throw err;
            item = fallback;
          }
        } else {
          // 跨节点单帖走现有服务端代理读取（Worker A 抓取对端 /posts/:id）。
          const post = await client.getRepostOrigin(query.node, query.id);
          item = postItemToFeedItem({ ...post, node_url: post.node_url ?? query.node }, query.node);
        }

        if (cancelled) return;
        setStatus({ kind: 'ready', item, isLocal: localNode });
      } catch (err) {
        if (cancelled) return;
        if (err instanceof ApiError && err.status === 404) {
          setStatus({ kind: 'error', message: t('postDetailNotFound') });
          return;
        }
        // 401/403：public-read 以外档位（或站主会话失效）不允许匿名查看，引导登录而不暴露内容
        if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
          setStatus({
            kind: 'error',
            message: t('postDetailLoginRequired'),
            loginRequired: true,
          });
          return;
        }
        const message =
          err instanceof ApiError
            ? getErrorMessage(err.body, t('postDetailLoadFailed'))
            : t('postDetailLoadFailed');
        setStatus({ kind: 'error', message });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [query, reloadKey]);

  function goBack(): void {
    if (typeof window === 'undefined') return;
    if (window.history.length > 1) {
      window.history.back();
    } else {
      window.location.href = '/';
    }
  }

  async function copyLink(): Promise<void> {
    if (!query) return;
    const url = `${window.location.origin}${buildPostDetailHref(query.node, query.id)}`;
    try {
      await navigator.clipboard.writeText(url);
      showToast(t('postDetailLinkCopied'));
    } catch {
      showToast(t('postDetailCopyFailed'), 'error');
    }
  }

  const workerB = resolveWorkerBBaseUrlSync();
  const profile = ownerProfile.value;
  const ready = status.kind === 'ready' ? status : null;
  const ownHandle = profile?.handle_qualified?.trim() || profile?.handle || undefined;
  const ownAvatarUrl =
    ready?.isLocal && profile?.avatar_key && workerB
      ? buildWorkerBImageUrl(workerB, profile.avatar_key)
      : undefined;

  return (
    <div class="pb-10">
      <div class="sticky top-0 z-10 flex items-center gap-3 border-b border-[#eff3f4] bg-white/85 px-4 py-2 backdrop-blur dark:border-[#2f3336] dark:bg-black/85">
        <button
          type="button"
          onClick={goBack}
          class="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-zinc-800 transition hover:bg-zinc-100 dark:text-zinc-100 dark:hover:bg-white/[0.08]"
          aria-label={t('postDetailBack')}
          title={t('postDetailBack')}
        >
          <ArrowLeft size={20} aria-hidden="true" />
        </button>
        <h1 class="min-w-0 flex-1 truncate text-[19px] font-extrabold text-zinc-950 dark:text-zinc-50">
          {t('postDetailTitle')}
        </h1>
        <button
          type="button"
          onClick={() => void copyLink()}
          disabled={!query?.id}
          class="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-zinc-800 transition hover:bg-zinc-100 disabled:cursor-not-allowed disabled:opacity-40 dark:text-zinc-100 dark:hover:bg-white/[0.08]"
          aria-label={t('postDetailCopyLink')}
          title={t('postDetailCopyLink')}
        >
          <Link2 size={18} aria-hidden="true" />
        </button>
        {isGuest && (
          <a
            href="/"
            class="shrink-0 rounded-full bg-accent-strong px-3 py-1.5 text-xs font-semibold text-accent-contrast transition hover:bg-accent-strong-hover"
          >
            {t('postDetailLogin')}
          </a>
        )}
      </div>

      {status.kind === 'loading' && (
        <div class="px-4 py-6 sm:px-6" aria-busy="true" aria-label={t('postDetailLoading')}>
          <div class="h-4 w-32 animate-pulse rounded bg-zinc-200 dark:bg-zinc-800" />
          <div class="mt-4 h-4 w-full animate-pulse rounded bg-zinc-200 dark:bg-zinc-800" />
          <div class="mt-2 h-4 w-4/5 animate-pulse rounded bg-zinc-200 dark:bg-zinc-800" />
        </div>
      )}

      {status.kind === 'error' && (
        <section class="px-4 py-8 text-center sm:px-6" role="alert">
          <p class="text-sm text-zinc-600 dark:text-zinc-300">{status.message}</p>
          <div class="mt-4 flex items-center justify-center gap-2">
            {status.loginRequired ? (
              <a
                href="/"
                class="inline-flex items-center gap-1.5 rounded-full bg-accent-strong px-4 py-1.5 text-sm font-semibold text-accent-contrast transition hover:bg-accent-strong-hover"
              >
                {t('postDetailGoLogin')}
              </a>
            ) : (
              query?.id && (
                <button
                  type="button"
                  onClick={() => setReloadKey((k) => k + 1)}
                  class="inline-flex items-center gap-1.5 rounded-full bg-accent-strong px-4 py-1.5 text-sm font-semibold text-accent-contrast transition hover:bg-accent-strong-hover"
                >
                  <RefreshCw size={14} aria-hidden="true" />
                  {t('postDetailRetry')}
                </button>
              )
            )}
            <button
              type="button"
              onClick={goBack}
              class="rounded-full border border-zinc-200 px-4 py-1.5 text-sm font-medium text-zinc-700 transition hover:bg-zinc-50 dark:border-zinc-700 dark:text-zinc-200 dark:hover:bg-zinc-800"
            >
              {t('postDetailBack')}
            </button>
          </div>
        </section>
      )}

      {ready && (
        <PostCard
          item={ready.item}
          variant="detail"
          authorHandle={
            ready.isLocal && !isGuest ? ownHandle : ready.item.author_handle
          }
          authorDisplayName={
            ready.isLocal && !isGuest
              ? profile?.display_name || ready.item.author_display_name
              : ready.item.author_display_name
          }
          authorAvatarUrl={isGuest ? undefined : ownAvatarUrl}
          authorEmailVerified={
            ready.isLocal && !isGuest
              ? profile?.email_verified === true
              : ready.item.author_email_verified === true
          }
          readOnly={isGuest}
          onReposted={() => setReloadKey((k) => k + 1)}
        />
      )}
    </div>
  );
}
