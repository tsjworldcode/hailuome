/** @jsxImportSource preact */
/**
 * LINK-PREVIEW-1：帖子正文渲染 —— 纯文本片段 + 可点击外链（不使用 innerHTML）。
 * 链接只放行 http/https，外链统一 noopener noreferrer nofollow。
 */
import type { VNode } from 'preact';
import { splitTextWithLinks } from '@hailuo/shared-utils';

export interface PostContentProps {
  readonly content: string;
  readonly class?: string;
}

export function PostContent({ content, class: className }: PostContentProps): VNode {
  const segments = splitTextWithLinks(content);
  return (
    <p class={className}>
      {segments.map((seg, i) =>
        seg.type === 'url' ? (
          <a
            key={i}
            href={seg.value}
            target="_blank"
            rel="noopener noreferrer nofollow"
            class="break-all text-sky-600 hover:underline dark:text-sky-400"
          >
            {seg.value}
          </a>
        ) : (
          <span key={i}>{seg.value}</span>
        ),
      )}
    </p>
  );
}
