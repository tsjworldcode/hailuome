/** @jsxImportSource preact */
/**
 * EXTERNAL-VIDEO-1：外部视频点击加载卡片（facade）。
 *
 * 隐私约束：点击前不请求任何第三方资源，也不渲染第三方缩略图；
 * 用户点击后才挂载官方 iframe（YouTube nocookie / Vimeo / Bilibili）或原生 <video>（直链文件）。
 */
import type { VNode } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { ExternalLink, Play } from 'lucide-preact';
import type { ExternalVideoInfo } from '../lib/externalVideo';
import { initLanguage, t } from '../lib/i18n';

export interface ExternalVideoFacadeCardProps {
  readonly video: ExternalVideoInfo;
  readonly title?: string | null;
}

/** 无缩略图时的确定性彩色海报底色（同一视频稳定，不再是一块纯黑）。 */
function posterBackground(seed: string): string {
  let hash = 0;
  for (let i = 0; i < seed.length; i += 1) {
    hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  }
  const hue = hash % 360;
  return `linear-gradient(135deg, hsl(${hue}, 46%, 26%), hsl(${(hue + 48) % 360}, 52%, 13%))`;
}

export function ExternalVideoFacadeCard({ video, title }: ExternalVideoFacadeCardProps): VNode {
  const [playing, setPlaying] = useState(false);
  const [thumbFailed, setThumbFailed] = useState(false);
  useEffect(() => {
    initLanguage();
  }, []);
  useEffect(() => {
    setPlaying(false);
    setThumbFailed(false);
  }, [video.watchUrl]);

  const rawTitle = (title ?? '').trim();
  const providerKey = video.providerLabel.toLowerCase();
  const displayTitle =
    rawTitle &&
    rawTitle.toLowerCase() !== 'youtube' &&
    rawTitle.toLowerCase() !== providerKey
      ? rawTitle
      : '';
  const isYouTube = video.provider === 'youtube';
  const playAria = isYouTube
    ? t('youtubePlayAria')
    : t('externalVideoPlayAria', undefined, { provider: video.providerLabel });
  const openLabel = isYouTube ? t('youtubeOpenOnYouTube') : t('externalVideoOpen');
  const networkHint = isYouTube
    ? t('youtubeNetworkHint')
    : t('externalVideoNetworkHint', undefined, { provider: video.providerLabel });
  const playerTitle =
    displayTitle || (isYouTube ? t('youtubeCardLabel') : video.providerLabel);
  // 封面统一走节点同源缩略图代理（YouTube/Vimeo/Bilibili），直链视频仅用彩色底图
  const thumbnailUrl =
    video.provider !== 'direct' && video.videoId && !thumbFailed
      ? `/media/thumb/${video.provider}/${encodeURIComponent(video.videoId)}`
      : '';

  return (
    <div class="mt-2 overflow-hidden rounded-2xl border border-zinc-300 bg-zinc-950 text-zinc-50 dark:border-zinc-600">
      {playing ? (
        video.provider === 'direct' && video.mediaUrl ? (
          <video
            src={video.mediaUrl}
            controls
            autoPlay
            playsinline
            preload="metadata"
            aria-label={playerTitle}
            class="aspect-video w-full bg-black object-contain"
          />
        ) : video.embedUrl ? (
          <iframe
            src={video.embedUrl}
            title={playerTitle}
            class="aspect-video w-full"
            allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share"
            allowFullScreen
            referrerpolicy="strict-origin-when-cross-origin"
            loading="lazy"
          />
        ) : null
      ) : (
        <button
          type="button"
          onClick={() => setPlaying(true)}
          aria-label={playAria}
          style={`background: ${posterBackground(video.watchUrl)}`}
          class="group relative block aspect-video w-full overflow-hidden text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-sky-400"
        >
          {thumbnailUrl && (
            <img
              src={thumbnailUrl}
              alt=""
              loading="lazy"
              decoding="async"
              referrerpolicy="no-referrer"
              onError={() => setThumbFailed(true)}
              class="absolute inset-0 h-full w-full object-cover transition-transform duration-300 group-hover:scale-[1.02]"
            />
          )}
          <span class="absolute inset-0 bg-[linear-gradient(180deg,rgba(0,0,0,0.08),rgba(0,0,0,0.18)_55%,rgba(0,0,0,0.78))]" />
          <span class="absolute inset-0 flex items-center justify-center">
            <span class="flex h-14 w-20 items-center justify-center rounded-2xl bg-[#ff0033] text-white shadow-lg transition-transform duration-150 group-hover:scale-105 group-active:scale-95">
              <Play size={28} fill="currentColor" strokeWidth={1.5} aria-hidden="true" />
            </span>
          </span>
          <span class="absolute inset-x-0 bottom-0 flex items-end bg-gradient-to-t from-black/85 via-black/45 to-transparent p-3">
            <span class="min-w-0">
              <span class="block text-xs font-medium text-zinc-300">{video.providerLabel}</span>
              {displayTitle && (
                <span class="mt-0.5 line-clamp-2 break-words text-sm font-semibold leading-5 text-white">
                  {displayTitle}
                </span>
              )}
            </span>
          </span>
        </button>
      )}
      <div class="flex items-center justify-between gap-3 border-t border-white/10 px-3 py-2">
        <span class="min-w-0 truncate text-xs text-zinc-400">
          {playing ? playerTitle : video.providerLabel}
        </span>
        <a
          href={video.watchUrl}
          target="_blank"
          rel="noopener noreferrer nofollow"
          class="inline-flex shrink-0 items-center gap-1 text-xs text-sky-400 hover:underline"
        >
          {openLabel}
          <ExternalLink size={12} aria-hidden="true" />
        </a>
      </div>
      <p class="border-t border-white/10 px-3 py-2 text-[11px] leading-4 text-zinc-400">
        {networkHint}
      </p>
    </div>
  );
}
