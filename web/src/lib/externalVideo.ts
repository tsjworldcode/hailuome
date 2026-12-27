/**
 * EXTERNAL-VIDEO-1：外部视频链接解析（纯前端展示，不改 Worker/D1、不代理视频流）。
 *
 * 支持：
 * - YouTube（委托 youtubeUrl.ts）
 * - Vimeo 数字视频页 / player.vimeo.com
 * - 哔哩哔哩 BV/av 视频页 / player.bilibili.com
 * - 直链视频文件（.mp4/.webm/.ogv/.mov/.m4v），由浏览器原生 <video> 播放
 *
 * 未知平台不强行 iframe 嵌入（多数站点禁止跨域嵌入或需要登录/DRM），回落普通链接卡片。
 */
import { splitTextWithLinks } from '@hailuo/shared-utils';
import { parseYouTubeUrl } from './youtubeUrl';

export type ExternalVideoProvider = 'youtube' | 'vimeo' | 'bilibili' | 'direct';

export interface ExternalVideoInfo {
  readonly provider: ExternalVideoProvider;
  readonly providerLabel: string;
  readonly watchUrl: string;
  /** YouTube 11 位 videoId（用于节点同源缩略图路径） */
  readonly videoId?: string;
  /** iframe 嵌入地址（YouTube/Vimeo/Bilibili） */
  readonly embedUrl?: string;
  /** 直链视频文件地址（direct） */
  readonly mediaUrl?: string;
}

const VIMEO_HOSTS = new Set(['vimeo.com', 'www.vimeo.com', 'player.vimeo.com']);
const BILIBILI_HOSTS = new Set(['bilibili.com', 'www.bilibili.com', 'm.bilibili.com', 'player.bilibili.com']);
const DIRECT_VIDEO_EXT_RE = /\.(?:mp4|webm|ogv|mov|m4v)$/i;
const VIMEO_ID_RE = /^\d{1,12}$/;
const BILI_BV_RE = /^BV[0-9A-Za-z]{10}$/;
const BILI_AV_RE = /^av\d+$/i;

function parseVimeo(url: URL): ExternalVideoInfo | null {
  const segments = url.pathname.split('/').filter(Boolean);
  let id = '';
  if (url.hostname === 'player.vimeo.com') {
    const idx = segments.indexOf('video');
    if (idx >= 0) id = segments[idx + 1] ?? '';
  } else {
    id = segments[0] ?? '';
  }
  if (!VIMEO_ID_RE.test(id)) return null;
  return {
    provider: 'vimeo',
    providerLabel: 'Vimeo',
    videoId: id,
    watchUrl: `https://vimeo.com/${id}`,
    embedUrl: `https://player.vimeo.com/video/${id}?autoplay=1&dnt=1`,
  };
}

function parseBilibili(url: URL): ExternalVideoInfo | null {
  const segments = url.pathname.split('/').filter(Boolean);
  let id = '';
  let param = 'bvid';
  if (segments[0] === 'video' && segments[1]) {
    id = segments[1];
  } else {
    const bvid = url.searchParams.get('bvid');
    const aid = url.searchParams.get('aid');
    if (bvid) {
      id = bvid;
    } else if (aid && /^\d+$/.test(aid)) {
      id = `av${aid}`;
    }
  }
  if (!BILI_BV_RE.test(id) && !BILI_AV_RE.test(id)) return null;
  if (BILI_AV_RE.test(id)) param = 'aid';
  const watchId = param === 'aid' ? id.slice(2) : id;
  const query = `${param}=${encodeURIComponent(watchId)}&page=1&high_quality=1&danmaku=0`;
  return {
    provider: 'bilibili',
    providerLabel: 'Bilibili',
    videoId: id,
    watchUrl: `https://www.bilibili.com/video/${id}`,
    embedUrl: `https://player.bilibili.com/player.html?${query}`,
  };
}

/** 解析单个外部视频 URL；非支持平台/非法参数返回 null。 */
export function parseExternalVideoUrl(raw: string): ExternalVideoInfo | null {
  const input = typeof raw === 'string' ? raw.trim() : '';
  if (!input) return null;
  const youtube = parseYouTubeUrl(input);
  if (youtube) {
    return {
      provider: 'youtube',
      providerLabel: 'YouTube',
      videoId: youtube.videoId,
      watchUrl: youtube.watchUrl,
      embedUrl: youtube.embedUrl,
    };
  }
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (url.username || url.password || url.port) return null;
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (VIMEO_HOSTS.has(host)) return parseVimeo(url);
  if (BILIBILI_HOSTS.has(host)) return parseBilibili(url);
  // 直链视频文件：只认路径扩展名，避免把普通网页误当视频
  if (DIRECT_VIDEO_EXT_RE.test(url.pathname)) {
    return {
      provider: 'direct',
      providerLabel: host.replace(/^www\./, ''),
      watchUrl: url.href,
      mediaUrl: url.href,
    };
  }
  return null;
}

/** 按正文链接顺序提取第一个支持的外部视频链接。 */
export function extractExternalVideoFromText(text: string): ExternalVideoInfo | null {
  if (!text) return null;
  for (const segment of splitTextWithLinks(text)) {
    if (segment.type !== 'url') continue;
    const video = parseExternalVideoUrl(segment.value);
    if (video) return video;
  }
  return null;
}

/** 帖子展示：优先正文中的外部视频链接，其次 link_preview.url；不新增任何抓取请求。 */
export function findExternalVideo(content: string, previewUrl?: string | null): ExternalVideoInfo | null {
  return (
    extractExternalVideoFromText(content || '') ||
    (previewUrl ? parseExternalVideoUrl(previewUrl) : null)
  );
}
