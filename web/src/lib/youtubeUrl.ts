/**
 * YOUTUBE-EMBED-1：YouTube 链接解析（纯前端展示用，不代理视频流、不改 Worker/D1）。
 *
 * 只接受标准 YouTube 视频页/短链/Shorts/Live/Embed URL，提取 11 位 videoId 后
 * 统一生成官方隐私增强嵌入地址（youtube-nocookie.com）；非法 host / ID 一律拒绝。
 */
import { splitTextWithLinks } from '@hailuo/shared-utils';

export interface YouTubeVideoInfo {
  readonly videoId: string;
  readonly watchUrl: string;
  readonly embedUrl: string;
}

const YOUTUBE_ID_RE = /^[A-Za-z0-9_-]{11}$/;

const YOUTUBE_HOSTS = new Set([
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'music.youtube.com',
  'youtube-nocookie.com',
  'www.youtube-nocookie.com',
  'youtu.be',
  'www.youtu.be',
]);

/** 解析单个 URL；非 YouTube 视频链接或非法 ID 返回 null。 */
export function parseYouTubeUrl(raw: string): YouTubeVideoInfo | null {
  const input = typeof raw === 'string' ? raw.trim() : '';
  if (!input) return null;
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (url.username || url.password || url.port) return null;
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (!YOUTUBE_HOSTS.has(host)) return null;

  const segments = url.pathname.split('/').filter(Boolean);
  let videoId = '';
  if (host === 'youtu.be' || host === 'www.youtu.be') {
    videoId = segments[0] ?? '';
  } else {
    const first = (segments[0] ?? '').toLowerCase();
    if (first === 'watch') {
      videoId = url.searchParams.get('v') ?? '';
    } else if (first === 'shorts' || first === 'live' || first === 'embed' || first === 'v') {
      videoId = segments[1] ?? '';
    }
  }
  if (!YOUTUBE_ID_RE.test(videoId)) return null;
  return {
    videoId,
    watchUrl: `https://www.youtube.com/watch?v=${videoId}`,
    // autoplay 仅在用户点击 facade 后加载 iframe 时生效；rel=0 减少推荐外溢
    embedUrl: `https://www.youtube-nocookie.com/embed/${videoId}?autoplay=1&rel=0&modestbranding=1`,
  };
}

/** 按正文链接顺序提取第一个 YouTube 视频链接。 */
export function extractYouTubeFromText(text: string): YouTubeVideoInfo | null {
  if (!text) return null;
  for (const segment of splitTextWithLinks(text)) {
    if (segment.type !== 'url') continue;
    const video = parseYouTubeUrl(segment.value);
    if (video) return video;
  }
  return null;
}

/**
 * 帖子展示优先从正文找 YouTube 链接（支持一条正文多个链接）；正文没有时回落
 * 服务端已抓取的 link_preview.url（不新增抓取，也不产生任何第三方请求）。
 */
export function findYouTubeVideo(content: string, previewUrl?: string | null): YouTubeVideoInfo | null {
  return extractYouTubeFromText(content || '') || (previewUrl ? parseYouTubeUrl(previewUrl) : null);
}
