/** @jsxImportSource preact */
/**
 * LINK-PREVIEW-1：帖子正文渲染 —— 纯文本片段 + 可点击外链（不使用 innerHTML）。
 * 链接只放行 http/https，外链统一 noopener noreferrer nofollow。
 * BILINGUAL-FOLD-1：检测到中英双语（English: 标记）时，中文默认展示，英文折叠在“English”按钮后。
 */
import type { VNode } from 'preact';
import { useState } from 'preact/hooks';
import { ChevronDown } from 'lucide-preact';
import { splitTextWithLinks } from '@hailuo/shared-utils';
import { splitBilingualContent } from '../lib/bilingualContent';
import { t } from '../lib/i18n';

export interface PostContentProps {
  readonly content: string;
  readonly class?: string;
}

function renderSegments(text: string, keyPrefix: string): VNode[] {
  return splitTextWithLinks(text).map((seg, i) =>
    seg.type === 'url' ? (
      <a
        key={`${keyPrefix}-${i}`}
        href={seg.value}
        target="_blank"
        rel="noopener noreferrer nofollow"
        class="break-all text-sky-600 hover:underline dark:text-sky-400"
      >
        {seg.value}
      </a>
    ) : (
      <span key={`${keyPrefix}-${i}`}>{seg.value}</span>
    ),
  );
}

export function PostContent({ content, class: className }: PostContentProps): VNode {
  const { zh, en } = splitBilingualContent(content);
  const [englishOpen, setEnglishOpen] = useState(false);
  if (!en) {
    return <p class={className}>{renderSegments(content, 'c')}</p>;
  }
  return (
    <div class={className}>
      <span class="block">{renderSegments(zh, 'zh')}</span>
      <button
        type="button"
        class="mt-2 inline-flex items-center gap-1 rounded-full border border-zinc-200 px-2.5 py-1 text-xs font-medium text-zinc-600 transition-colors hover:bg-zinc-50 hover:text-zinc-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-sky-500 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
        aria-expanded={englishOpen}
        onClick={() => setEnglishOpen((open) => !open)}
      >
        <ChevronDown
          class={`h-3.5 w-3.5 transition-transform ${englishOpen ? 'rotate-0' : '-rotate-90'}`}
          aria-hidden="true"
        />
        <span>{englishOpen ? t('postEnglishHide') : t('postEnglishShow')}</span>
      </button>
      {englishOpen && (
        <div class="mt-2 border-l-2 border-zinc-200 pl-3 text-zinc-700 dark:border-zinc-700 dark:text-zinc-300">
          {renderSegments(en, 'en')}
        </div>
      )}
    </div>
  );
}
