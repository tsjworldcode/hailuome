/**
 * LINK-PREVIEW-1：发帖时抓取首个外链的链接预览（仅标题 + 描述，不下载第三方图片）。
 *
 * 设计要点：
 * - 只在发帖 / 编辑（URL 变化）时由 Worker A 抓一次，读帖路径（Worker B / 前端）零外部请求；
 * - 失败静默降级：发帖永远成功，只是没有预览卡片；
 * - SSRF 守卫：仅 http/https 默认端口，拒绝私网/环回/链路本地/元数据/userinfo，重定向 manual 逐跳校验（最多 5 跳）；
 * - 响应体最多读 64KB、8 秒总超时（含多跳 Cookie 同意重定向）、只接受 HTML；
 * - 日志只记脱敏 host，不打印完整 URL（12-anti-deanonymization）。
 */
import type { LinkPreview } from '@hailuo/shared-types';
import {
  assertSafeLinkPreviewFetchUrl,
  bytesToHex,
  extractFirstLinkUrl,
  isLinkPreviewFetchEnabled,
  isPrivateProofTargetAllowed,
  linkPreviewDomain,
  normalizeLinkPreview,
  redactOutboundUrlHost,
} from '@hailuo/shared-utils';
import { resolveContentDb } from '../db/bindings';
import type { Env } from '../env';

const FETCH_TIMEOUT_MS = 8_000;
const MAX_HTML_BYTES = 64 * 1024;
const MAX_OEMBED_BYTES = 128 * 1024;
/** LINK-AI-SUMMARY-1：生成概述+评论时需要读正文，HTML 上限放宽到 256KB，正文摘录最多 6000 字符。 */
const MAX_ARTICLE_HTML_BYTES = 256 * 1024;
const MAX_ARTICLE_TEXT_CHARS = 6000;
/**
 * 允许最多 5 跳重定向：部分媒体站点会先跳到统一登录/ Cookie 同意域名再跳回
 * （例如 Nature：303 → idp.nature.com/authorize → /transit → 原文 200），
 * 原 2 跳上限会让这类正常文章始终拿不到预览。
 */
const MAX_REDIRECTS = 5;
/** 同一 URL 的预览缓存复用窗口（天）；过期后允许重新抓取。 */
const URL_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/** X/Twitter 状态页是 JS 登录壳，静态 HTML 只有站点名；走官方 oEmbed 拿真实推文正文。 */
const X_STATUS_HOSTS = new Set([
  'x.com',
  'www.x.com',
  'mobile.x.com',
  'twitter.com',
  'www.twitter.com',
  'mobile.twitter.com',
]);
const X_OEMBED_ENDPOINT = 'https://publish.twitter.com/oembed?url=';

function isXStatusUrl(url: URL): boolean {
  if (!X_STATUS_HOSTS.has(url.hostname.toLowerCase())) return false;
  return /^\/[^/]+\/status\/\d+/i.test(url.pathname);
}

function decodeHtmlEntities(raw: string): string {
  return raw
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#0*39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex: string) => {
      const cp = parseInt(hex, 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/&#(\d+);/g, (_m, dec: string) => {
      const cp = parseInt(dec, 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    });
}

function stripHtmlToText(raw: string): string {
  // 先剥 HTML 标签再解实体：否则标题里的 &lt;测试&gt; 解码成 <测试> 后会被当成标签删掉
  return decodeHtmlEntities(raw.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim());
}

/** 从 X oEmbed 返回的 blockquote HTML 中提取推文正文（只取第一个 <p>，不含署名/日期）。 */
function extractTweetTextFromOEmbedHtml(html: string): string {
  const p = html.match(/<p\b[^>]*>([\s\S]*?)<\/p>/i);
  if (!p?.[1]) return '';
  return stripHtmlToText(p[1].replace(/<br\s*\/?>/gi, ' '));
}

function extractXHandle(authorUrl: string): string {
  try {
    const seg = new URL(authorUrl).pathname.replace(/^\/+|\/+$/g, '').split('/')[0] ?? '';
    return /^[A-Za-z0-9_]{1,30}$/.test(seg) ? seg : '';
  } catch {
    return '';
  }
}

function parseMetaTagAttributes(tag: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRe = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
  let m: RegExpExecArray | null;
  while ((m = attrRe.exec(tag)) !== null) {
    const key = m[1].toLowerCase();
    const value = m[2] ?? m[3] ?? m[4] ?? '';
    attrs[key] = decodeHtmlEntities(value);
  }
  return attrs;
}

/**
 * 解析 HTML 里的标题与描述：优先 og:title / og:description，再 twitter:* 与普通 description / <title>。
 * 导出供契约测试直接喂样例 HTML。
 */
export function parseHtmlLinkPreview(html: string): { title: string; description: string } {
  const metaMap = new Map<string, string>();
  const metaRe = /<meta\b[^>]*>/gi;
  let m: RegExpExecArray | null;
  while ((m = metaRe.exec(html)) !== null) {
    const attrs = parseMetaTagAttributes(m[0]);
    const key = (attrs.property || attrs.name || '').trim().toLowerCase();
    const content = attrs.content ?? '';
    if (!key || !content) continue;
    // 先出现的同 key 保留（通常就是页面顶部首选）
    if (!metaMap.has(key)) metaMap.set(key, content);
  }

  const titleCandidates = [
    metaMap.get('og:title'),
    metaMap.get('twitter:title'),
    metaMap.get('title'),
  ];
  const descCandidates = [
    metaMap.get('og:description'),
    metaMap.get('twitter:description'),
    metaMap.get('description'),
  ];

  let title = '';
  for (const c of titleCandidates) {
    const cleaned = stripHtmlToText(c ?? '');
    if (cleaned) {
      title = cleaned;
      break;
    }
  }
  let description = '';
  for (const c of descCandidates) {
    const cleaned = stripHtmlToText(c ?? '');
    if (cleaned) {
      description = cleaned;
      break;
    }
  }

  if (!title) {
    const titleTag = html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
    if (titleTag?.[1]) title = stripHtmlToText(titleTag[1]);
  }
  if (!description) {
    const descTag =
      html.match(/<meta\b[^>]*\bname\s*=\s*["']description["'][^>]*\bcontent\s*=\s*["']([^"']*)["'][^>]*>/i) ??
      html.match(/<meta\b[^>]*\bcontent\s*=\s*["']([^"']*)["'][^>]*\bname\s*=\s*["']description["'][^>]*>/i);
    if (descTag?.[1]) description = stripHtmlToText(descTag[1]);
  }

  const normalized = normalizeLinkPreview({ url: 'https://example.invalid/', title, description });
  return {
    title: normalized?.title ?? '',
    description: normalized?.description ?? '',
  };
}

async function readTextLimited(res: Response, maxBytes: number): Promise<string> {
  const body = res.body;
  if (!body) {
    const buf = await res.arrayBuffer();
    return new TextDecoder('utf-8').decode(buf.slice(0, maxBytes));
  }
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const remain = maxBytes - total;
      const chunk = value.byteLength > remain ? value.subarray(0, remain) : value;
      chunks.push(chunk);
      total += chunk.byteLength;
      if (value.byteLength > remain) break;
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      /* 提前取消读取失败不影响已读内容 */
    }
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder('utf-8').decode(merged);
}

interface SafeTextFetchResult {
  text: string;
  contentType: string;
  finalUrl: URL;
}

/**
 * 带 SSRF 守卫与逐跳重定向校验的 GET 文本抓取（HTML 与 oEmbed JSON 共用）。
 * 超时 / 守卫拦截 / 非 2xx / 重定向超限返回 null。
 */
async function fetchTextFollowingSafeRedirects(
  rawUrl: string,
  opts: { allowPrivate?: boolean; timeoutMs?: number; accept: string; maxBytes: number },
): Promise<SafeTextFetchResult | null> {
  const timeoutMs = opts.timeoutMs ?? FETCH_TIMEOUT_MS;
  const initial = assertSafeLinkPreviewFetchUrl(rawUrl, { allowPrivate: opts.allowPrivate });
  if (!initial.ok) {
    console.warn('[link-preview] URL 被安全守卫拒绝', {
      host: redactOutboundUrlHost(rawUrl),
      reason: initial.reason,
    });
    return null;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let current = initial.url;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      // 每一跳都重新跑守卫，防止服务端 302 到内网/元数据地址
      const guarded = assertSafeLinkPreviewFetchUrl(current.toString(), {
        allowPrivate: opts.allowPrivate,
      });
      if (!guarded.ok) return null;

      const res = await fetch(guarded.url.toString(), {
        method: 'GET',
        redirect: 'manual',
        headers: {
          Accept: opts.accept,
          // 中性 UA：不暴露站主信息 / 节点私密信息
          'User-Agent': 'hailuo-node/1.0',
        },
        signal: controller.signal,
      });

      if (REDIRECT_STATUSES.has(res.status)) {
        const location = res.headers.get('location');
        try {
          await res.body?.cancel();
        } catch {
          /* ignore */
        }
        if (!location || hop === MAX_REDIRECTS) return null;
        try {
          current = new URL(location, current);
        } catch {
          return null;
        }
        continue;
      }

      if (!res.ok) {
        try {
          await res.body?.cancel();
        } catch {
          /* ignore */
        }
        return null;
      }
      const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
      const text = await readTextLimited(res, opts.maxBytes);
      return { text, contentType, finalUrl: guarded.url };
    }
    return null;
  } catch (err) {
    console.warn('[link-preview] 抓取失败', {
      host: redactOutboundUrlHost(rawUrl),
      reason: err instanceof Error ? err.name : 'unknown',
    });
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * X/Twitter 状态页专用：调用官方 oEmbed（publish.twitter.com → publish.x.com 会 301 一次，
 * 同样逐跳过 SSRF 守卫），从返回的 blockquote HTML 提取作者与推文正文。
 */
async function fetchXStatusPreview(
  rawUrl: string,
  opts?: { allowPrivate?: boolean; timeoutMs?: number },
): Promise<LinkPreview | null> {
  // omit_script=1 只要数据不要 <script>；dnt=true 请对方不跟踪
  const oembedUrl = `${X_OEMBED_ENDPOINT}${encodeURIComponent(rawUrl)}&omit_script=1&dnt=true`;
  const fetched = await fetchTextFollowingSafeRedirects(oembedUrl, {
    allowPrivate: opts?.allowPrivate,
    timeoutMs: opts?.timeoutMs,
    accept: 'application/json',
    maxBytes: MAX_OEMBED_BYTES,
  });
  if (!fetched) return null;
  try {
    const json = JSON.parse(fetched.text) as {
      author_name?: unknown;
      author_url?: unknown;
      html?: unknown;
    };
    const authorName =
      typeof json.author_name === 'string' ? stripHtmlToText(json.author_name) : '';
    const handle = typeof json.author_url === 'string' ? extractXHandle(json.author_url) : '';
    const tweetText = typeof json.html === 'string' ? extractTweetTextFromOEmbedHtml(json.html) : '';
    const title = authorName
      ? `${authorName}${handle ? ` (@${handle})` : ''}`
      : handle
        ? `@${handle}`
        : '';
    return normalizeLinkPreview({ url: rawUrl, title, description: tweetText });
  } catch {
    return null;
  }
}

/**
 * LINK-AI-SUMMARY-1：从 HTML 里提取正文段落文本，供 Workers AI 生成概述+评论。
 * 纯函数，去掉脚本/样式/导航/页脚等噪声；优先 <article>/<main>，段落不足时回落整页文本。
 * 导出供契约测试直接喂样例 HTML。
 */
export function extractReadableArticleText(html: string): string {
  if (!html) return '';
  // 注意：抓取有字节上限，页面可能在 <script> 内被截断；结束标签可能不存在，必须一直剥到末尾，
  // 否则 YouTube 等站点首屏的内联配置脚本会被当成正文送给模型（LINK-AI-SUMMARY-2）。
  const cleaned = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(
      /<(script|style|noscript|template|svg|canvas|iframe|object|embed)\b[^>]*>[\s\S]*?(?:<\/\1>|$)/gi,
      ' ',
    )
    .replace(
      /<(nav|header|footer|aside|form|button|select|textarea)\b[^>]*>[\s\S]*?(?:<\/\1>|$)/gi,
      ' ',
    );

  const scoped =
    cleaned.match(/<article\b[^>]*>([\s\S]*?)<\/article>/i)?.[1] ??
    cleaned.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i)?.[1] ??
    cleaned;

  const toPlainText = (fragment: string): string =>
    decodeHtmlEntities(
      fragment
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<[^>]+>/g, ' '),
    )
      .replace(/[ \t\f\v]+/g, ' ')
      .replace(/\s*\n\s*/g, '\n')
      .replace(/\n{2,}/g, '\n')
      .trim();

  const blocks: string[] = [];
  const seen = new Set<string>();
  const blockRe = /<(p|h[1-3]|li)\b[^>]*>([\s\S]*?)<\/\1>/gi;
  let match: RegExpExecArray | null;
  while ((match = blockRe.exec(scoped)) !== null) {
    const text = toPlainText(match[2] ?? '').replace(/\n+/g, ' ').trim();
    if ([...text].length < 12 || seen.has(text)) continue;
    seen.add(text);
    blocks.push(text);
    if ([...blocks.join('\n')].length >= MAX_ARTICLE_TEXT_CHARS) break;
  }

  let text = blocks.join('\n');
  if ([...text].length < 120) {
    const fallback = toPlainText(scoped);
    if ([...fallback].length > [...text].length) text = fallback;
  }
  // 兜底：拒绝明显是 JS/配置转储的“正文”（无段落且括号/分号密度高）
  if (looksLikeCodeDump(text)) return '';
  return [...text].slice(0, MAX_ARTICLE_TEXT_CHARS).join('').trim();
}

function looksLikeCodeDump(text: string): boolean {
  if (!text || [...text].length < 120) return false;
  const braces = (text.match(/[{}]/g) || []).length;
  const semicolons = (text.match(/;/g) || []).length;
  const codeSignals = /(?:function\s+\w+\s*\(|window\.[A-Za-z_$]|ytcfg\.set|__INITIAL_STATE__|__NEXT_DATA__)/;
  return codeSignals.test(text) && (braces >= 6 || semicolons >= 10);
}

export interface FetchedLinkArticle {
  preview: LinkPreview | null;
  title: string;
  description: string;
  articleText: string;
  /** LINK-AI-SUMMARY-2：video 表示材料只有视频标题/频道/简介，提示词必须用“标题称”归因，不能写成已确认事实 */
  sourceKind?: 'article' | 'video';
}

/** 解析 YouTube 视频 URL（watch / shorts / embed / live / youtu.be），返回标准 watch 地址与视频 ID。 */
export function parseYouTubeVideoUrl(rawUrl: string): { videoId: string; canonicalUrl: string } | null {
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.toLowerCase().replace(/^(?:www|m)\./, '');
    let videoId = '';
    if (host === 'youtu.be') {
      videoId = u.pathname.split('/')[1] ?? '';
    } else if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
      if (u.pathname === '/watch') {
        videoId = u.searchParams.get('v') ?? '';
      } else if (/^\/(?:shorts|embed|live)\//.test(u.pathname)) {
        videoId = u.pathname.split('/')[2] ?? '';
      }
    }
    if (!/^[A-Za-z0-9_-]{6,20}$/.test(videoId)) return null;
    return {
      videoId,
      canonicalUrl: `https://www.youtube.com/watch?v=${videoId}`,
    };
  } catch {
    return null;
  }
}

/**
 * LINK-AI-SUMMARY-2：YouTube 视频页专用抓取。
 * YouTube 把 og:title / og:description 放在 HTML 约 800KB 之后（head 里先塞了大量内联配置脚本），
 * 256KB 的通用正文抓取只会拿到 ytBootstrapConfig 等配置文本，绝不能送进模型。
 * 改走官方 oEmbed（固定公网域名 + 同样逐跳 SSRF 校验），只取真实视频标题与频道名。
 */
async function fetchYouTubeVideoForSummary(
  rawUrl: string,
  opts?: { allowPrivate?: boolean; timeoutMs?: number },
): Promise<FetchedLinkArticle | null> {
  const parsedUrl = parseYouTubeVideoUrl(rawUrl);
  if (!parsedUrl) return null;
  const oembedUrl = `https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(parsedUrl.canonicalUrl)}`;
  const fetched = await fetchTextFollowingSafeRedirects(oembedUrl, {
    allowPrivate: opts?.allowPrivate,
    timeoutMs: opts?.timeoutMs ?? 6000,
    accept: 'application/json',
    maxBytes: MAX_OEMBED_BYTES,
  });
  if (!fetched) return null;
  try {
    const json = JSON.parse(fetched.text) as { title?: unknown; author_name?: unknown };
    const title = typeof json.title === 'string' ? stripHtmlToText(json.title) : '';
    const author = typeof json.author_name === 'string' ? stripHtmlToText(json.author_name) : '';
    if (!title) return null;
    const preview = normalizeLinkPreview({
      url: rawUrl,
      title,
      description: author ? `频道：${author}` : 'YouTube 视频',
    });
    return {
      preview,
      title,
      description: author,
      articleText: '',
      sourceKind: 'video',
    };
  } catch {
    return null;
  }
}

/**
 * LINK-AI-SUMMARY-1：抓取链接页面供概述+评论使用（元数据 + 正文摘录）。
 * 复用链接预览同一套 SSRF 守卫与逐跳重定向校验；失败返回 null，由调用方静默降级。
 * 导出供契约测试 mock globalThis.fetch。
 */
export async function fetchLinkArticleForSummary(
  rawUrl: string,
  opts?: { allowPrivate?: boolean; timeoutMs?: number },
): Promise<FetchedLinkArticle | null> {
  const initial = assertSafeLinkPreviewFetchUrl(rawUrl, { allowPrivate: opts?.allowPrivate });
  if (!initial.ok) {
    console.warn('[link-summary] URL 被安全守卫拒绝', {
      host: redactOutboundUrlHost(rawUrl),
      reason: initial.reason,
    });
    return null;
  }

  // X/Twitter 状态页静态 HTML 只有登录壳，走官方 oEmbed 拿推文正文
  if (isXStatusUrl(initial.url)) {
    const preview = await fetchXStatusPreview(rawUrl, opts);
    if (!preview) return null;
    return {
      preview,
      title: preview.title,
      description: preview.description,
      articleText: preview.description,
      sourceKind: 'article',
    };
  }

  // YouTube 视频页：直接走官方 oEmbed，避免把 800KB 之后的标题丢掉、误把配置脚本当正文
  if (parseYouTubeVideoUrl(rawUrl)) {
    return fetchYouTubeVideoForSummary(rawUrl, opts);
  }

  const fetched = await fetchTextFollowingSafeRedirects(rawUrl, {
    allowPrivate: opts?.allowPrivate,
    timeoutMs: opts?.timeoutMs,
    accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5',
    maxBytes: MAX_ARTICLE_HTML_BYTES,
  });
  if (!fetched) return null;

  const contentType = fetched.contentType;
  if (
    contentType &&
    !contentType.includes('text/html') &&
    !contentType.includes('application/xhtml+xml')
  ) {
    return null;
  }

  const parsed = parseHtmlLinkPreview(fetched.text);
  const domainRoot = linkPreviewDomain(rawUrl).split('.')[0]?.toLowerCase() ?? '';
  const isSiteShell =
    !parsed.description && Boolean(parsed.title) && parsed.title.trim().toLowerCase() === domainRoot;
  const preview = isSiteShell
    ? null
    : normalizeLinkPreview({ url: rawUrl, title: parsed.title, description: parsed.description });
  const articleText = extractReadableArticleText(fetched.text);
  if (!preview && !articleText) return null;
  return {
    preview,
    title: parsed.title,
    description: parsed.description,
    articleText: articleText || parsed.description,
    sourceKind: 'article',
  };
}

/**
 * 抓取单个 URL 的预览元数据。任何失败（守卫拦截 / 非 HTML / 超时 / 无标题描述）返回 null。
 * 导出供契约测试 mock globalThis.fetch。
 */
export async function fetchLinkPreviewForUrl(
  rawUrl: string,
  opts?: { allowPrivate?: boolean; timeoutMs?: number },
): Promise<LinkPreview | null> {
  const initial = assertSafeLinkPreviewFetchUrl(rawUrl, { allowPrivate: opts?.allowPrivate });
  if (!initial.ok) {
    console.warn('[link-preview] URL 被安全守卫拒绝', {
      host: redactOutboundUrlHost(rawUrl),
      reason: initial.reason,
    });
    return null;
  }

  // X/Twitter 状态页：静态 HTML 是 JS 壳只有 title="X"，必须走官方 oEmbed 才能拿到正文
  if (isXStatusUrl(initial.url)) {
    return fetchXStatusPreview(rawUrl, opts);
  }

  const fetched = await fetchTextFollowingSafeRedirects(rawUrl, {
    allowPrivate: opts?.allowPrivate,
    timeoutMs: opts?.timeoutMs,
    accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5',
    maxBytes: MAX_HTML_BYTES,
  });
  if (!fetched) return null;

  const contentType = fetched.contentType;
  if (contentType && !contentType.includes('text/html') && !contentType.includes('application/xhtml+xml')) {
    return null;
  }

  const parsed = parseHtmlLinkPreview(fetched.text);
  // 静态页只拿到站点名且无描述（如未适配站点 / 登录墙）→ 不生成空壳卡片，前端只显示可点击链接
  const domainRoot = linkPreviewDomain(rawUrl).split('.')[0]?.toLowerCase() ?? '';
  if (!parsed.description && parsed.title && parsed.title.trim().toLowerCase() === domainRoot) {
    return null;
  }
  return normalizeLinkPreview({
    url: rawUrl,
    title: parsed.title,
    description: parsed.description,
  });
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return bytesToHex(new Uint8Array(digest));
}

/** 读取多条帖子的预览（站主直读列表 / Cron 刷新 posts:latest 用）。失败 fail-soft 返回空表。 */
export async function loadPostLinkPreviewMap(
  env: Env,
  postIds: readonly string[],
): Promise<Map<string, LinkPreview>> {
  const map = new Map<string, LinkPreview>();
  const ids = [...new Set(postIds.filter((id) => typeof id === 'string' && id.length > 0))];
  if (ids.length === 0) return map;
  if (!isLinkPreviewFetchEnabled(env.LINK_PREVIEW_ENABLED)) return map;
  try {
    const placeholders = ids.map(() => '?').join(', ');
    const result = await resolveContentDb(env)
      .prepare(
        `SELECT post_id, url, title, description
           FROM post_link_previews
          WHERE post_id IN (${placeholders})`,
      )
      .bind(...ids)
      .all<{ post_id: string; url: string; title: string; description: string }>();
    for (const row of result.results ?? []) {
      const preview = normalizeLinkPreview(row);
      if (preview) map.set(row.post_id, preview);
    }
  } catch (err) {
    console.warn('[link-preview] 批量读取预览失败（fail-soft）', err instanceof Error ? err.name : 'unknown');
  }
  return map;
}

export async function deletePostLinkPreview(env: Env, postId: string): Promise<void> {
  if (!postId) return;
  try {
    await resolveContentDb(env)
      .prepare(`DELETE FROM post_link_previews WHERE post_id = ?`)
      .bind(postId)
      .run();
  } catch (err) {
    console.warn('[link-preview] 删除预览失败（fail-soft）', err instanceof Error ? err.name : 'unknown');
  }
}

async function upsertPostLinkPreview(
  env: Env,
  postId: string,
  url: string,
  urlHash: string,
  preview: LinkPreview,
  fetchedAt: string,
): Promise<void> {
  await resolveContentDb(env)
    .prepare(
      `INSERT INTO post_link_previews (post_id, url, url_hash, title, description, fetched_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(post_id) DO UPDATE SET
         url = excluded.url,
         url_hash = excluded.url_hash,
         title = excluded.title,
         description = excluded.description,
         fetched_at = excluded.fetched_at`,
    )
    .bind(postId, url, urlHash, preview.title, preview.description, fetchedAt)
    .run();
}

/**
 * 发帖 / 编辑正文时解析并保存该帖的链接预览：
 * - 无链接或开关关闭 → 清掉旧预览并返回 null；
 * - 同一帖同一 URL 已有预览 → 直接复用（不重复出站）；
 * - 同一 URL 7 天内有其他帖的预览 → 复用缓存（不重复出站）；
 * - 否则抓一次，失败时清掉旧预览并返回 null。
 */
export async function resolveLinkPreviewForPost(
  env: Env,
  postId: string,
  content: string,
  prefetched?: { url: string; preview: LinkPreview | null },
): Promise<LinkPreview | null> {
  if (!postId) return null;
  if (!isLinkPreviewFetchEnabled(env.LINK_PREVIEW_ENABLED)) {
    await deletePostLinkPreview(env, postId);
    return null;
  }
  const rawUrl = extractFirstLinkUrl(content);
  if (!rawUrl) {
    await deletePostLinkPreview(env, postId);
    return null;
  }
  try {
    // LINK-AI-SUMMARY-1：链接帖自动概述时已抓过同一页面，直接复用，避免重复出站与超时
    if (prefetched && prefetched.url === rawUrl) {
      if (!prefetched.preview) {
        await deletePostLinkPreview(env, postId);
        return null;
      }
      const reused = normalizeLinkPreview(prefetched.preview);
      if (reused) {
        const urlHash = await sha256Hex(rawUrl);
        await upsertPostLinkPreview(env, postId, rawUrl, urlHash, reused, new Date().toISOString());
        return reused;
      }
    }

    const contentDb = resolveContentDb(env);
    const existing = await contentDb
      .prepare(
        `SELECT url, title, description
           FROM post_link_previews
          WHERE post_id = ? LIMIT 1`,
      )
      .bind(postId)
      .first<{ url: string; title: string; description: string }>();
    if (existing && existing.url === rawUrl) {
      const reused = normalizeLinkPreview(existing);
      if (reused) return reused;
    }

    const urlHash = await sha256Hex(rawUrl);
    const cutoff = new Date(Date.now() - URL_CACHE_TTL_MS).toISOString();
    const cached = await contentDb
      .prepare(
        `SELECT title, description
           FROM post_link_previews
          WHERE url_hash = ? AND fetched_at >= ?
          ORDER BY fetched_at DESC
          LIMIT 1`,
      )
      .bind(urlHash, cutoff)
      .first<{ title: string; description: string }>();
    if (cached) {
      const reused = normalizeLinkPreview({
        url: rawUrl,
        title: cached.title,
        description: cached.description,
      });
      if (reused) {
        await upsertPostLinkPreview(env, postId, rawUrl, urlHash, reused, new Date().toISOString());
        return reused;
      }
    }

    const fetched = await fetchLinkPreviewForUrl(rawUrl, {
      allowPrivate: isPrivateProofTargetAllowed(env),
    });
    if (!fetched) {
      await deletePostLinkPreview(env, postId);
      return null;
    }
    const saved: LinkPreview = { url: rawUrl, title: fetched.title, description: fetched.description };
    await upsertPostLinkPreview(env, postId, rawUrl, urlHash, saved, new Date().toISOString());
    console.log('[link-preview] 已生成预览', {
      post_id: postId,
      host: linkPreviewDomain(rawUrl),
    });
    return saved;
  } catch (err) {
    // 任何存储/网络异常都不阻断发帖
    console.warn('[link-preview] 解析预览失败（fail-soft）', {
      host: redactOutboundUrlHost(rawUrl),
      reason: err instanceof Error ? err.name : 'unknown',
    });
    return null;
  }
}
