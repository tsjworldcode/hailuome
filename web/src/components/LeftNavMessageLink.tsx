/** @jsxImportSource preact */
import { useEffect, useState } from 'preact/hooks';
import { MessageCircle } from 'lucide-preact';
import { unreadDmCount, refreshUnreadDmCount } from '../lib/dmUnreadStore';
import { prefetchMessagingAssets } from '../lib/prefetchMessaging';
import { t } from '../lib/i18n';

interface Props {
  readonly active?: boolean;
}

/** 侧栏私信入口 + 未读红点（M10-4）。 */
export function LeftNavMessageLink({ active = false }: Props) {
  const [count, setCount] = useState(unreadDmCount.value);

  useEffect(() => {
    const unsub = unreadDmCount.subscribe((v) => setCount(v));
    void refreshUnreadDmCount();
    return unsub;
  }, []);

  // UX-APPLE-1b：窄轨图标；lg+ 展开短文案（与 LeftNav / 消息 / 群聊同构，避免桌面端视觉漂移）
  const baseCls =
    'relative flex items-center justify-center gap-0 rounded-full px-3 py-2.5 text-[18px] transition-colors lg:justify-start lg:gap-3';
  const cls = active
    ? `${baseCls} bg-sky-50 font-semibold text-sky-700 dark:bg-sky-500/10 dark:text-sky-300`
    : `${baseCls} font-normal text-zinc-800 hover:bg-zinc-100 hover:text-zinc-950 dark:text-zinc-200 dark:hover:bg-zinc-900 dark:hover:text-zinc-50`;

  return (
    <a
      href="/messages"
      class={cls}
      aria-label={t('navMessages')}
      title={t('navMessages')}
      aria-current={active ? 'page' : undefined}
      onMouseEnter={prefetchMessagingAssets}
      onFocus={prefetchMessagingAssets}
      onTouchStart={prefetchMessagingAssets}
    >
      <span class="relative inline-flex shrink-0">
        <MessageCircle size={26} strokeWidth={active ? 2.5 : 2} aria-hidden="true" />
        {count > 0 && (
          <span
            class="absolute -right-1 -top-1 min-w-[1.1rem] rounded-full bg-danger-strong px-1 text-center text-[10px] font-bold leading-4 text-accent-contrast"
            aria-label={t('navUnreadDmAria', undefined, { count })}
          >
            {count > 99 ? '99+' : count}
          </span>
        )}
      </span>
      <span class="hidden truncate text-[15px] font-medium lg:inline lg:text-[17px]">{t('navMessages')}</span>
    </a>
  );
}
