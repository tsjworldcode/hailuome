/** @jsxImportSource preact */
/**
 * NCF-WEB-2：PostCard 以展示为主；交互状态机在 hooks/postCard。
 * PostCardProps 保持稳定（Timeline / Profile 调用方零改）。
 */
import '@fontsource-variable/inter';
import type { VNode } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { MessageCircle, Repeat2, Heart, Bookmark, Share, EyeOff, Sparkles } from 'lucide-preact';
import { ConfirmDialog } from './ConfirmDialog';
import { ImageLightbox } from './ImageLightbox';
import type { LinkPreview } from '@hailuo/shared-types';
import type { FeedItem } from '../lib/api';
import { rewriteImageUrlsForBrowser } from '../lib/mediaUrls';
import { MediaImage } from './MediaImage';
import { VerifiedBadge } from './VerifiedBadge';
import { PostContent } from './PostContent';
import { LinkPreviewCard } from './LinkPreviewCard';
import { ExternalVideoFacadeCard } from './ExternalVideoFacadeCard';
import { findExternalVideo } from '../lib/externalVideo';
import { formatRelativeTime } from '../lib/timeFormat';
import { initLanguage, language, t } from '../lib/i18n';
import { type Explanation, feedItemInterestHandle } from '../lib/forYou';
import { formatPublicHandleDisplay } from '../lib/handleDisplay';
import {
  REPLY_MAX_LENGTH,
  usePostBookmark,
  usePostEngagementSignals,
  usePostInteractions,
  usePostNegativeFeedback,
  usePostRepost,
} from '../hooks/postCard';

// M7-5b-2 + UX-FEED-FLUSH-1：X 风格列表行（border-b 贴齐）；互动逻辑见 NCF-WEB-2 hooks。
// UX-FEED-FLUSH-1：时间线帖与帖贴齐（border-b 列表行，无圆角卡片间距）。
// 向后兼容：extractDomain / formatRelativeTime / onDelete / 行操作壳等既有契约保留。

export interface PostCardProps {
  readonly item: FeedItem;
  /** 注入"现在"以便测试稳定输出；默认运行时 Date.now() */
  readonly now?: number;
  /**
   * 可选删除回调；传入则渲染「删除」按钮（M7-4 Profile 用）。
   * Timeline（M7-2）不传，按钮不渲染，外观零变化。
   */
  readonly onDelete?: () => void | Promise<void>;
  /** 删除中态（disable 按钮 + 文字"删除中…"），由调用方控制 */
  readonly isDeleting?: boolean;
  /** PROFILE-BATCH-DELETE-1：个人主页批量管理模式显示勾选框 */
  readonly selectable?: boolean;
  readonly selected?: boolean;
  readonly onToggleSelect?: () => void;
  readonly selectDisabled?: boolean;
  /** 修改正文回调（Profile 站主原帖传入；返回 false 表示失败并保持编辑态） */
  readonly onEdit?: (content: string) => Promise<boolean> | boolean;
  /** M7-9b：For-You 推荐理由（解释卡片）。 */
  readonly explanation?: Explanation;
  /** M7-22：覆盖作者 handle（本节点帖子用站主真实 handle） */
  readonly authorHandle?: string;
  /** M7-22：覆盖作者显示名 */
  readonly authorDisplayName?: string;
  /** 站主已设置头像时，帖子卡片优先展示真实头像。 */
  readonly authorAvatarUrl?: string;
  /** M7-31c：作者邮箱已验证蓝标 */
  readonly authorEmailVerified?: boolean;
  /** M9-1-5：转发成功后回调（Timeline 重拉 For you） */
  readonly onReposted?: () => void;
  /** UX-FEED-REPOST-COUNT-1：当前列表可见的本源转发条数（非全网） */
  readonly repostCount?: number;
  /** POST-DETAIL-1：帖子详情页链接；传入后时间戳与整卡可点进详情页（交互元素与文本选中除外） */
  readonly postHref?: string;
  /** PUBLIC-SHARE-1：公开分享只读模式（未登录访客），隐藏互动操作，不发起互动/Token 请求 */
  readonly readOnly?: boolean;
  /** USER-PROFILE-1：作者头像/昵称点击跳转链接（本人 /profile，好友 /user/?node=&handle=） */
  readonly authorHref?: string;
  /** POST-FONT-1：列表 15px/20px，详情页 17px/24px（对齐 X 时间线 / 单帖页字级） */
  readonly variant?: 'timeline' | 'detail';
}

/**
 * 从节点 URL 派生 `@handle` 文本（X 视觉占位，与登录用户名无关）。
 */
function deriveHandle(url: string): string {
  try {
    const host = new URL(url).host.replace(/^www\./, '');
    const seg = host.split('.')[0] ?? host;
    return seg.slice(0, 16);
  } catch {
    return url.slice(0, 16);
  }
}

/** FNV-1a 32-bit 字符串哈希，仅做视觉散列。 */
function fnv1a32(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0;
  }
  return h >>> 0;
}

function avatarHue(url: string): number {
  return fnv1a32(url) % 360;
}

function avatarLetter(domain: string): string {
  const c = domain.trim().charAt(0);
  return c ? c.toUpperCase() : '?';
}

/** EXTERNAL-VIDEO-1：支持的外部视频链接走点击加载 facade，其它链接回落普通预览卡片。 */
function PostLinkPreview({
  content,
  preview,
}: {
  readonly content: string;
  readonly preview?: LinkPreview | null;
}): VNode | null {
  const video = findExternalVideo(content, preview?.url ?? null);
  if (video) return <ExternalVideoFacadeCard video={video} title={preview?.title} />;
  return <LinkPreviewCard preview={preview} />;
}

export function PostCard({
  item,
  now,
  onDelete,
  isDeleting,
  selectable,
  selected,
  onToggleSelect,
  selectDisabled,
  onEdit,
  explanation,
  authorHandle,
  authorDisplayName,
  authorAvatarUrl,
  authorEmailVerified,
  onReposted,
  repostCount = 0,
  postHref,
  readOnly = false,
  authorHref,
  variant = 'timeline',
}: PostCardProps): VNode {
  // POST-FONT-1：对齐 X 正文字级/行高/字距/颜色（浅色 #0f1419、深色 #e7e9ea）
  // UX-POLISH-1：中文正文行高从 20px 放宽到 22px（详情 26px），长段中文更透气、不挤成一块
  const postTextClass =
    variant === 'detail'
      ? 'whitespace-pre-wrap break-words font-post tracking-normal font-normal text-[17px] leading-[26px] text-[#0f1419] dark:text-[#e7e9ea]'
      : 'whitespace-pre-wrap break-words font-post tracking-normal font-normal text-[15px] leading-[22px] text-[#0f1419] dark:text-[#e7e9ea]';
  const replyTextClass =
    'whitespace-pre-wrap break-words font-post tracking-normal font-normal text-[15px] leading-[22px] text-[#0f1419] dark:text-[#e7e9ea]';
  useEffect(() => {
    initLanguage();
  }, []);

  const images = rewriteImageUrlsForBrowser(item.image_urls);
  const videos = rewriteImageUrlsForBrowser(item.video_urls ?? []);
  // 原生上传视频与图片互斥，才隐藏图片网格；正文里的外部视频链接可能同时配了用户主动上传的截图，
  // 数据里无法可靠区分封面与普通图片，优先保留用户图片不误隐藏。
  const hasNativeVideoCard = videos.length > 0;
  const extraCount = images.length > 4 ? images.length - 4 : 0;
  const visibleImages = images.slice(0, 4);
  const gridCols = visibleImages.length <= 1 ? 'grid-cols-1' : 'grid-cols-2';
  const handle = authorHandle ?? deriveHandle(item.node_url);
  const handleLabel = formatPublicHandleDisplay(handle);
  const displayName =
    (authorDisplayName && authorDisplayName.trim()) || handleLabel || handle;
  const hue = avatarHue(item.node_url);
  const letter = avatarLetter(displayName);
  // UX-POLISH-1：头像饱和度略降（60%/55% → 54%/48%），在浅色时间线上不再荧光刺眼
  const avatarStyle = `background-color: hsl(${hue}, 54%, 48%)`;
  const isOfficialPost = item.source_type === 'official';
  const isRepostCard = item.post_kind === 'repost' && Boolean(item.repost_of);
  const interactionNodeUrl =
    isRepostCard && item.repost_of ? item.repost_of.node_url : item.node_url;
  const interactionPostId =
    isRepostCard && item.repost_of ? item.repost_of.post_id : item.post_id;
  const negativeFeedbackHandle = feedItemInterestHandle(item);

  const { articleRef, tagsRef } = usePostEngagementSignals({
    handle,
    content: item.content,
  });

  const { bookmarked, bookmarkBusy, toggleBookmark } = usePostBookmark({
    postId: item.post_id,
    content: item.content,
    visibleImages,
    authorHandle: handle,
    tagsRef,
  });

  const {
    likeCount,
    replyCount,
    likedByMe,
    interactionBusy,
    replyOpen,
    replyText,
    setReplyText,
    replies,
    replyBusy,
    toggleLike,
    openReplies,
    submitReply,
  } = usePostInteractions({
    isOfficialPost,
    interactionNodeUrl,
    interactionPostId,
    disabled: readOnly,
  });

  const {
    repostBusy,
    repostConfirmOpen,
    setRepostConfirmOpen,
    originPost,
    originLoading,
    originUnavailable,
    confirmRepost,
  } = usePostRepost({
    item,
    handle,
    isOfficialPost,
    isRepostCard,
    onReposted,
    publicReadOnly: readOnly,
  });
  const { hidden, negativeBusy, handleNegativeFeedback } = usePostNegativeFeedback({
    isOfficialPost,
    negativeFeedbackHandle,
  });

  if (!isOfficialPost && hidden) return null as unknown as VNode;

  // UX-APPLE-9：图片灯箱状态（点击缩略图 → 全屏查看）
  // - 默认展示当前帖图；repost 内原帖图点击时把 images 替换为原帖图集。
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [lightboxIndex, setLightboxIndex] = useState(0);
  const [lightboxImages, setLightboxImages] = useState<readonly string[]>(images);
  const openLightbox = (i: number) => {
    setLightboxIndex(i);
    setLightboxOpen(true);
  };
  const closeLightbox = () => setLightboxOpen(false);
  const handleLightboxIndexChange = (next: number) => setLightboxIndex(next);

  // 站主原帖编辑（仅 Profile 传入 onEdit）：内联编辑，保存成功后由父级更新列表
  const POST_EDIT_MAX_LENGTH = 1200;
  const [editing, setEditing] = useState(false);
  const [editDraft, setEditDraft] = useState(item.content);
  const [editBusy, setEditBusy] = useState(false);
  const editNormalized = editDraft.replace(/\r\n?/g, '\n').trimEnd();
  const editCount = [...editNormalized].length;
  const editTooLong = editCount > POST_EDIT_MAX_LENGTH;
  const editCanSave = Boolean(editNormalized.trim()) && !editTooLong && !editBusy;
  const canEdit = Boolean(onEdit) && !isRepostCard && !isOfficialPost;
  function startEdit(): void {
    setEditDraft(item.content);
    setEditing(true);
  }
  async function submitEdit(): Promise<void> {
    if (!onEdit || !editCanSave) return;
    setEditBusy(true);
    try {
      const ok = await onEdit(editNormalized);
      if (ok !== false) setEditing(false);
    } catch {
      // 错误提示由调用方负责；失败保持编辑态，避免用户输入丢失
    } finally {
      setEditBusy(false);
    }
  }

  const avatarNode = authorAvatarUrl ? (
    <MediaImage
      src={authorAvatarUrl}
      alt=""
      loading="lazy"
      class="h-10 w-10 shrink-0 rounded-full object-cover ring-1 ring-black/5 dark:ring-white/10"
      ariaHidden
    />
  ) : (
    <div
      class="flex h-10 w-10 shrink-0 select-none items-center justify-center rounded-full text-base font-bold text-white ring-1 ring-black/5 dark:ring-white/10"
      style={avatarStyle}
      aria-hidden="true"
    >
      {letter}
    </div>
  );

  return (
    <article
      ref={articleRef}
      class="group relative border-b border-[#eff3f4] bg-transparent px-4 py-3 transition-colors hover:bg-zinc-50 sm:px-6 dark:border-[#2f3336] dark:hover:bg-white/[0.03]"
      // POST-DETAIL-1：整卡点击进详情页；按钮/链接/输入框/视频/回复区与划词选择不触发跳转
      onClick={
        postHref
          ? (e) => {
              if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) {
                return;
              }
              const target = e.target as HTMLElement | null;
              if (!target) return;
              if (
                target.closest(
                  'a, button, input, textarea, select, label, video, [role="button"], [data-post-no-nav]',
                )
              ) {
                return;
              }
              const selection = typeof window !== 'undefined' ? window.getSelection()?.toString() : '';
              if (selection) return;
              window.location.href = postHref;
            }
          : undefined
      }
    >
      <div class="flex gap-3">
        {selectable && (
          <label class="flex shrink-0 items-start pt-1.5">
            <input
              type="checkbox"
              class="h-4 w-4 cursor-pointer accent-sky-600 disabled:cursor-not-allowed disabled:opacity-50"
              checked={Boolean(selected)}
              onChange={() => onToggleSelect?.()}
              disabled={Boolean(selectDisabled)}
              aria-label={t('postSelectAria')}
            />
          </label>
        )}
        {authorHref ? (
          <a
            href={authorHref}
            class="shrink-0"
            aria-label={t('userProfileOpenAria', undefined, { name: displayName })}
            onClick={(e) => e.stopPropagation()}
          >
            {avatarNode}
          </a>
        ) : (
          avatarNode
        )}

        <div class="flex min-w-0 flex-1 flex-col">
          <header class="flex items-baseline gap-1.5 text-sm">
            {isOfficialPost && (
              <span class="shrink-0 rounded-full border border-sky-200 bg-sky-50 px-2 py-0.5 text-[11px] font-semibold text-sky-700 dark:border-sky-500/30 dark:bg-sky-500/10 dark:text-sky-200">
                {t('postOfficialBadge')}
              </span>
            )}
            {authorHref ? (
              <a
                href={authorHref}
                class="truncate text-[15px] font-bold text-zinc-950 hover:underline dark:text-zinc-50"
                title={displayName}
                onClick={(e) => e.stopPropagation()}
              >
                {displayName}
              </a>
            ) : (
              <span
                class="truncate text-[15px] font-bold text-zinc-950 dark:text-zinc-50"
                title={displayName}
              >
                {displayName}
              </span>
            )}
            {authorEmailVerified && <VerifiedBadge />}
            <span class="truncate text-zinc-500 dark:text-zinc-400">{handleLabel}</span>
            <span class="text-zinc-500 dark:text-zinc-400" aria-hidden="true">·</span>
            {postHref ? (
              <a
                href={postHref}
                class="shrink-0 text-zinc-500 tabular-nums hover:underline dark:text-zinc-400"
                title={item.created_at}
                aria-label={t('postDetailOpenAria')}
                onClick={(e) => e.stopPropagation()}
              >
                <time dateTime={item.created_at}>
                  {formatRelativeTime(item.created_at, now, language.value)}
                </time>
              </a>
            ) : (
              <time
                class="shrink-0 text-zinc-500 tabular-nums hover:underline dark:text-zinc-400"
                dateTime={item.created_at}
                title={item.created_at}
              >
                {formatRelativeTime(item.created_at, now, language.value)}
              </time>
            )}
            {!editing && (canEdit || onDelete) && (
              <div class="ml-auto flex shrink-0 items-center gap-1.5">
                {canEdit && (
                  <button
                    type="button"
                    class="rounded-full border border-zinc-200 px-2 py-0.5 text-xs font-medium text-zinc-600 hover:bg-zinc-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
                    onClick={startEdit}
                    disabled={isDeleting}
                    aria-label={t('postEditAria')}
                  >
                    {t('postEdit')}
                  </button>
                )}
                {onDelete && (
                  <button
                    type="button"
                    class="shrink-0 rounded-full border border-rose-200 px-2 py-0.5 text-xs font-medium text-rose-700 hover:bg-rose-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-rose-500/40 dark:text-rose-300 dark:hover:bg-rose-500/10"
                    onClick={() => void onDelete()}
                    disabled={isDeleting}
                    aria-label={t('postDeleteAria')}
                  >
                    {isDeleting ? t('postDeleting') : t('postDelete')}
                  </button>
                )}
              </div>
            )}
          </header>

          {explanation && explanation.length > 0 && (
            <p
              class="mt-1 flex flex-wrap items-center gap-x-1 text-xs text-sky-700 dark:text-sky-300"
              role="note"
              aria-label={t('postReason')}
            >
              <Sparkles size={12} aria-hidden={true} />
              {explanation.map((r, i) => (
                <span
                  key={
                    r.kind === 'author'
                      ? `author:${r.handle}`
                      : r.kind === 'tag'
                        ? `tag:${r.tag}`
                        : r.kind === 'dwell'
                          ? `dwell:${r.handle}`
                          : 'top-pick'
                  }
                >
                  {i > 0 && <span class="mx-1 text-fg3" aria-hidden={true}>·</span>}
                  {r.kind === 'author'
                    ? t('postReasonAuthor', undefined, { handle: formatPublicHandleDisplay(r.handle) || r.handle })
                    : r.kind === 'tag'
                      ? t('postReasonTag', undefined, { tag: r.tag })
                      : r.kind === 'dwell'
                        ? t('postReasonDwell', undefined, { handle: formatPublicHandleDisplay(r.handle) || r.handle })
                        : t('postReasonTopPick')}
                </span>
              ))}
            </p>
          )}

          {isRepostCard && (
            <p class="mt-1 text-sm text-fg2">
              {t('postRepostedBy', undefined, { handle: displayName })}
            </p>
          )}

          {!isRepostCard &&
            (editing ? (
              <div class="mt-1">
                <textarea
                  class="hailuo-focus-field w-full resize-y rounded-xl border border-zinc-200 bg-white px-3 py-2 text-[15px] leading-6 text-zinc-900 outline-none placeholder:text-zinc-400 disabled:cursor-not-allowed disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-50 dark:placeholder:text-zinc-500"
                  rows={4}
                  value={editDraft}
                  placeholder={t('postEditPlaceholder')}
                  onInput={(e) => setEditDraft((e.target as HTMLTextAreaElement).value)}
                  disabled={editBusy}
                  aria-label={t('postEditAria')}
                />
                <div class="mt-1.5 flex items-center justify-between gap-2">
                  <span
                    class={`text-xs tabular-nums ${
                      editTooLong ? 'text-rose-600 dark:text-rose-400' : 'text-zinc-500 dark:text-zinc-400'
                    }`}
                  >
                    {editCount}/{POST_EDIT_MAX_LENGTH}
                  </span>
                  <div class="flex items-center gap-1.5">
                    <button
                      type="button"
                      class="rounded-full border border-zinc-200 px-3 py-1 text-xs font-medium text-zinc-600 hover:bg-zinc-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
                      onClick={() => setEditing(false)}
                      disabled={editBusy}
                    >
                      {t('postEditCancel')}
                    </button>
                    <button
                      type="button"
                      class="rounded-full bg-accent-strong px-3 py-1 text-xs font-semibold text-accent-contrast hover:bg-accent-strong-hover disabled:cursor-not-allowed disabled:opacity-50"
                      onClick={() => void submitEdit()}
                      disabled={!editCanSave}
                    >
                      {editBusy ? t('postEditSaving') : t('postEditSave')}
                    </button>
                  </div>
                </div>
                {editTooLong && (
                  <p class="mt-1 text-xs text-rose-600 dark:text-rose-400" role="alert">
                    {t('composerTooLong', undefined, { max: POST_EDIT_MAX_LENGTH })}
                  </p>
                )}
              </div>
            ) : (
              <PostContent
                content={item.content}
                class={`mt-1.5 ${postTextClass}`}
              />
            ))}

          {/* LINK-PREVIEW-1 / YOUTUBE-EMBED-1：正文下方链接预览卡片（YouTube 链接改为点击加载播放器；编辑中不展示） */}
          {!isRepostCard && !editing && (
            <PostLinkPreview content={item.content} preview={item.link_preview} />
          )}

          {/* VIDEO-1：帖子视频（单帖最多 1 个；controls + playsinline，支持 Range 拖动） */}
          {!isRepostCard && videos.length > 0 && (
            <div class="mt-3 overflow-hidden rounded-2xl bg-black ring-1 ring-[#eff3f4] dark:ring-[#2f3336]">
              <video
                src={videos[0]}
                controls
                playsinline
                preload="metadata"
                aria-label={t('postVideoAria')}
                class="max-h-[510px] w-full object-contain"
              />
            </div>
          )}

          {!isRepostCard && visibleImages.length > 0 && !hasNativeVideoCard && (
            <div
              class={`mt-3 grid gap-0.5 overflow-hidden rounded-2xl ring-1 ring-[#eff3f4] dark:ring-[#2f3336] ${gridCols} ${
                visibleImages.length === 1
                  ? 'aspect-[16/10] max-h-[510px]'
                  : 'h-[min(510px,70vw)] max-h-[510px]'
              }`}
            >
              {visibleImages.map((src, i) => (
                <button
                  key={src}
                  type="button"
                  onClick={() => {
                    setLightboxImages(images);
                    openLightbox(i);
                  }}
                  aria-label={t('lightboxOpenAria')}
                  class="group/lightbox relative block h-full w-full cursor-zoom-in focus:outline-none focus-visible:ring-2 focus-visible:ring-sky-500/80"
                >
                  <MediaImage
                    src={src}
                    alt=""
                    loading="lazy"
                    decoding="async"
                    sizes="(max-width: 760px) 100vw, 760px"
                    class={
                      visibleImages.length === 1
                        ? 'h-full w-full object-cover object-top transition group-hover/lightbox:opacity-95'
                        : 'h-full min-h-0 w-full object-cover transition group-hover/lightbox:opacity-95'
                    }
                  />
                </button>
              ))}
              {extraCount > 0 && (
                <p class="col-span-full px-2 pb-2 text-xs text-zinc-500 dark:text-zinc-400">
                  {t('postMoreImages', undefined, { count: extraCount })}
                </p>
              )}
            </div>
          )}

          {isRepostCard && item.repost_of && (
            <div class="mt-3 rounded-xl border border-zinc-300 bg-zinc-50/80 p-3 dark:border-zinc-700 dark:bg-zinc-900/40">
              <p class="text-xs text-zinc-500 dark:text-zinc-400">
                {formatPublicHandleDisplay(item.repost_of.author_handle)}
              </p>
              {originLoading && (
                <p class="mt-2 text-sm text-zinc-500 dark:text-zinc-400">{t('feedLoadingMore')}</p>
              )}
              {originUnavailable && !originLoading && (
                <p class="mt-2 text-sm text-fg2">
                  {t('postRepostOriginUnavailable')}
                </p>
              )}
              {originPost && !originLoading && (
                <>
                  <PostContent
                    content={originPost.content}
                    class={`mt-2 ${postTextClass}`}
                  />
                  <PostLinkPreview content={originPost.content} preview={originPost.link_preview} />
                  {(originPost.video_urls?.length ?? 0) > 0 && (
                    <div class="mt-2 overflow-hidden rounded-2xl bg-black ring-1 ring-[#eff3f4] dark:ring-[#2f3336]">
                      <video
                        src={rewriteImageUrlsForBrowser(originPost.video_urls ?? [])[0]}
                        controls
                        playsinline
                        preload="metadata"
                        aria-label={t('postVideoAria')}
                        class="max-h-[510px] w-full object-contain"
                      />
                    </div>
                  )}
                  {originPost.image_urls.length > 0 && (originPost.video_urls?.length ?? 0) === 0 && (
                    <div
                      class={`mt-2 grid gap-0.5 overflow-hidden rounded-2xl ring-1 ring-[#eff3f4] dark:ring-[#2f3336] ${
                        originPost.image_urls.length === 1 ? 'grid-cols-1 aspect-[16/10] max-h-[510px]' : 'grid-cols-2 h-[min(510px,70vw)] max-h-[510px]'
                      }`}
                    >
                      {rewriteImageUrlsForBrowser(originPost.image_urls).slice(0, 4).map((src) => (
                        <button
                          key={src}
                          type="button"
                          onClick={() => {
                            const urls = rewriteImageUrlsForBrowser(originPost.image_urls);
                            const i = Math.max(0, urls.indexOf(src));
                            openLightbox(i);
                            // 复用同一灯箱：把可见图集替换成原帖图
                            setLightboxImages(urls);
                          }}
                          aria-label={t('lightboxOpenAria')}
                          class="group/lightbox relative block h-full w-full cursor-zoom-in focus:outline-none focus-visible:ring-2 focus-visible:ring-sky-500/80"
                        >
                          <MediaImage
                            src={src}
                            alt=""
                            loading="lazy"
                            decoding="async"
                            sizes="(max-width: 760px) 50vw, 380px"
                            class={
                              originPost.image_urls.length === 1
                                ? 'h-full w-full object-cover object-top transition group-hover/lightbox:opacity-95'
                                : 'h-full min-h-0 w-full object-cover transition group-hover/lightbox:opacity-95'
                            }
                          />
                        </button>
                      ))}
                    </div>
                  )}
                </>
              )}
            </div>
          )}

          {/* UX-POST-ACTIONS-ALIGN-1：操作行已在头像旁的正文列内，勿再 pl-[52px]（会二次缩进、整排看起来靠右）。
              与正文左缘对齐 + justify-between 均分（推特式），比「全部挤左」更稳。
              PUBLIC-SHARE-1：公开分享只读访客不渲染互动操作行，避免匿名触发 Token/写请求。 */}
          {!readOnly && (
          <div
            class="mt-3 flex w-full max-w-md items-center justify-between text-[13px] font-medium text-zinc-500 dark:text-zinc-400"
            role="group"
            aria-label={t('postActions')}
          >
            <button
              type="button"
              class={'group inline-flex min-h-[44px] min-w-[44px] items-center justify-center gap-1.5 rounded-full px-2.5 transition-colors hover:bg-zinc-100 hover:text-[rgb(var(--fg-2))] dark:hover:bg-white/[0.06] disabled:cursor-not-allowed disabled:opacity-50 ' + (replyOpen ? 'text-sky-500 dark:text-sky-400' : '')}
              aria-label={`${t('postReply')}，${replyCount}`}
              aria-pressed={replyOpen}
              title={t('postReply')}
              onClick={() => void openReplies()}
              disabled={isOfficialPost}
            >
              <MessageCircle size={18} strokeWidth={2} aria-hidden="true" />
              {replyCount > 0 && <span class="text-xs tabular-nums">{replyCount}</span>}
            </button>
            <button
              type="button"
              class="group inline-flex min-h-[44px] min-w-[44px] items-center justify-center gap-1.5 rounded-full px-2.5 transition-colors hover:bg-zinc-100 hover:text-[rgb(var(--fg-2))] dark:hover:bg-white/[0.06] disabled:cursor-not-allowed disabled:opacity-50"
              aria-label={`${t('postRepost')}，${repostBusy ? '…' : repostCount}`}
              title={isRepostCard || isOfficialPost ? t('postComingSoon', undefined, { action: t('postRepost') }) : t('postRepost')}
              onClick={() => setRepostConfirmOpen(true)}
              disabled={isOfficialPost || isRepostCard || repostBusy}
            >
              <Repeat2 size={18} strokeWidth={2} aria-hidden="true" />
              {(repostBusy || repostCount > 0) && (
                <span class="text-xs tabular-nums">{repostBusy ? '…' : repostCount}</span>
              )}
            </button>
            <button
              type="button"
              class={'group inline-flex min-h-[44px] min-w-[44px] items-center justify-center gap-1.5 rounded-full px-2.5 transition-colors hover:bg-zinc-100 hover:text-[rgb(var(--fg-2))] dark:hover:bg-white/[0.06] disabled:cursor-not-allowed disabled:opacity-50 ' + (likedByMe ? 'text-rose-500 dark:text-rose-400' : '')}
              aria-label={`${t('postLike')}，${likeCount}`}
              aria-pressed={likedByMe}
              title={t('postLike')}
              onClick={() => void toggleLike()}
              disabled={isOfficialPost || interactionBusy}
            >
              <Heart size={18} strokeWidth={2} fill={likedByMe ? 'currentColor' : 'none'} aria-hidden="true" />
              {likeCount > 0 && <span class="text-xs tabular-nums">{likeCount}</span>}
            </button>
            <button
              type="button"
              class={
                'group inline-flex min-h-[44px] min-w-[44px] items-center justify-center gap-1.5 rounded-full px-2.5 transition-colors hover:bg-zinc-100 hover:text-[rgb(var(--fg-2))] dark:hover:bg-white/[0.06] disabled:cursor-not-allowed disabled:opacity-50 ' +
                (bookmarked ? 'text-amber-500 dark:text-amber-400' : '')
              }
              aria-label={`${bookmarked ? t('postBookmarkRemove') : t('postBookmarkAdd')}，${bookmarked ? 1 : 0}`}
              aria-pressed={bookmarked}
              title={bookmarked ? t('postBookmarkAddedTitle') : t('postBookmarkAdd')}
              onClick={() => void toggleBookmark()}
              disabled={bookmarkBusy}
            >
              <Bookmark
                size={18}
                strokeWidth={2}
                fill={bookmarked ? 'currentColor' : 'none'}
                aria-hidden="true"
              />
              {bookmarked && <span class="text-xs tabular-nums">1</span>}
            </button>
            {!isOfficialPost && (
              <button
                type="button"
                class="group inline-flex min-h-[44px] min-w-[44px] items-center justify-center gap-1.5 rounded-full px-2.5 transition-colors hover:bg-zinc-100 hover:text-[rgb(var(--fg-2))] dark:hover:bg-white/[0.06] disabled:cursor-not-allowed disabled:opacity-50"
                aria-label={t('postNotInterested')}
                title={t('postNotInterestedTitle')}
                onClick={() => void handleNegativeFeedback()}
                disabled={negativeBusy}
              >
                <EyeOff size={18} strokeWidth={2} aria-hidden="true" />
              </button>
            )}
            <button
              type="button"
              class="group inline-flex min-h-[44px] min-w-[44px] items-center justify-center gap-1.5 rounded-full px-2.5 transition-colors hover:bg-zinc-100 hover:text-[rgb(var(--fg-2))] dark:hover:bg-white/[0.06] disabled:cursor-default disabled:opacity-50"
              aria-label={`${t('postShare')}，0`}
              title={t('postComingSoon', undefined, { action: t('postShare') })}
              disabled
            >
              <Share size={18} strokeWidth={2} aria-hidden="true" />
            </button>
          </div>
          )}

          {/* UX-APPLE-8：回复区与 PostCard 卡片同底色、无独立边框；顶部一根淡线分段；评论列表项用左侧对话线 + 平齐文字，不再渲染小框卡片。
              - 容器 `bg-transparent` + `border-t border-zinc-200/70 dark:border-zinc-800/80` 与 PostCard 卡片同色调融合
              - 输入 textarea 无边框、靠同页底色，仅 focus 时 sky 描边
              - 单条评论 `li` 去掉 `rounded-md border bg-white`，改为透明 + 左侧 2px 浅灰线 + pl-3 缩进；元信息 + 内容平齐排
              - 提交按钮保持 rounded-full sky，与 InlineComposer 同源 */}
          {!readOnly && replyOpen && (
            <div data-post-no-nav class="mt-3 border-t border-zinc-200/70 pt-3 dark:border-zinc-800/80">
              <div class="flex gap-2">
                <textarea
                  value={replyText}
                  onInput={(e) => setReplyText((e.currentTarget as HTMLTextAreaElement).value)}
                  maxLength={REPLY_MAX_LENGTH}
                  rows={2}
                  placeholder={t('postReplyPlaceholder')}
                  aria-label={t('postReplyPlaceholder')}
                  class="hailuo-focus min-h-16 flex-1 resize-y rounded-full border border-transparent bg-transparent px-3 py-2 text-[15px] text-zinc-900 outline-none transition focus:border-sky-500 dark:text-zinc-50 dark:placeholder:text-zinc-500"
                />
                <button
                  type="button"
                  onClick={() => void submitReply()}
                  disabled={replyBusy || replyText.trim().length === 0}
                  class="h-9 shrink-0 self-end rounded-full bg-accent-strong px-4 text-sm font-semibold text-accent-contrast transition hover:bg-accent-strong-hover disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {replyBusy ? t('postReplySubmitting') : t('postReply')}
                </button>
              </div>
              {replies.length > 0 && (
                <ul class="mt-3 space-y-2">
                  {replies.map((reply) => (
                    <li key={reply.id} class="border-l-2 border-zinc-200/70 pl-3 dark:border-zinc-700/70">
                      <div class="flex items-center gap-1 text-xs text-zinc-500 dark:text-zinc-400">
                        <span class="font-medium text-zinc-800 dark:text-zinc-200">
                          {formatPublicHandleDisplay(reply.actor_handle)}
                        </span>
                        <span aria-hidden="true">·</span>
                        <time dateTime={reply.created_at}>{formatRelativeTime(reply.created_at, now, language.value)}</time>
                      </div>
                      <p class={`mt-0.5 ${replyTextClass}`}>{reply.content}</p>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </div>
      </div>

      {!readOnly && (
        <ConfirmDialog
          open={repostConfirmOpen}
          pending={repostBusy}
          title={t('postRepostDialogTitle')}
          body={<p>{t('postRepostConfirm')}</p>}
          cancelLabel={t('postRepostDialogCancel')}
          confirmLabel={t('postRepostDialogConfirm')}
          confirmPendingLabel={t('postRepostBusy')}
          icon={<Repeat2 size={20} strokeWidth={2} aria-hidden="true" />}
          onCancel={() => {
            if (!repostBusy) setRepostConfirmOpen(false);
          }}
          onConfirm={() => void confirmRepost()}
        />
      )}

      {/* UX-APPLE-9：图片灯箱全屏浮层（fixed + z-50） */}
      {lightboxOpen && (
        <ImageLightbox
          images={lightboxImages}
          index={lightboxIndex}
          alt={displayName}
          onClose={closeLightbox}
          onIndexChange={handleLightboxIndexChange}
        />
      )}
    </article>
  );
}
