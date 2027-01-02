/** @jsxImportSource preact */
/**
 * LINK-PREVIEW-1：链接预览卡片（只展示域名 + 标题 + 描述）。
 *
 * 隐私约束：刻意不渲染第三方 og:image 缩略图，避免看帖者浏览器直连第三方图床暴露 IP，
 * 也不产生读帖时的外部请求；卡片整块可点击跳转外链（noopener noreferrer nofollow）。
 */
import type { VNode } from 'preact';
import type { LinkPreview } from '@hailuo/shared-types';
import { linkPreviewDomain, normalizeLinkPreview } from '@hailuo/shared-utils';

export interface LinkPreviewCardProps {
  readonly preview?: LinkPreview | null;
}

export function LinkPreviewCard({ preview }: LinkPreviewCardProps): VNode | null {
  // 再次清洗：远端节点透传的数据不可信，字段/URL 非法时直接不渲染卡片
  const safe = normalizeLinkPreview(preview);
  if (!safe) return null;
  const domain = linkPreviewDomain(safe.url) || safe.url;
  return (
    <a
      href={safe.url}
      target="_blank"
      rel="noopener noreferrer nofollow"
      class="mt-2 block overflow-hidden rounded-2xl border border-zinc-300 bg-zinc-50/60 transition-colors hover:bg-zinc-100/70 dark:border-zinc-600 dark:bg-white/[0.03] dark:hover:bg-white/[0.06]"
    >
      <div class="px-3 py-2.5">
        <div class="truncate text-xs text-zinc-500 dark:text-zinc-400">{domain}</div>
        {safe.title && (
          <div class="mt-0.5 line-clamp-2 break-words text-[15px] font-semibold leading-5 text-zinc-900 dark:text-zinc-50">
            {safe.title}
          </div>
        )}
        {safe.description && (
          <p class="mt-1 line-clamp-2 break-words text-sm leading-5 text-zinc-500 dark:text-zinc-400">
            {safe.description}
          </p>
        )}
      </div>
    </a>
  );
}
