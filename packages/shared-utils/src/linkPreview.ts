/**
 * LINK-PREVIEW-1：链接预览纯工具（Worker A 抓取/校验 + Worker B DTO 映射 + Web 渲染共用）。
 *
 * 约束：
 * - 预览只包含 url / title / description（不抓第三方缩略图，避免看帖者浏览器直连第三方图床）；
 * - 抓取目标守卫：仅 http/https 默认端口（80/443），拒绝私网/环回/链路本地/元数据主机与 userinfo；
 * - 字段统一做空白折叠与长度截断，远端传入的预览必须先经 normalizeLinkPreview 清洗。
 */
import { isBlockedIpv4, isBlockedIpv6 } from './ssrfGuard';

export interface LinkPreviewData {
  url: string;
  title: string;
  description: string;
}

export const LINK_PREVIEW_URL_MAX = 2048;
export const LINK_PREVIEW_TITLE_MAX = 160;
export const LINK_PREVIEW_DESCRIPTION_MAX = 300;

/** 抓取开关默认开启；仅显式 false/0/off/no 才关闭（LINK-PREVIEW-1）。 */
export function isLinkPreviewFetchEnabled(raw?: string | null): boolean {
  if (typeof raw !== 'string') return true;
  const v = raw.trim().toLowerCase();
  return !(v === 'false' || v === '0' || v === 'off' || v === 'no');
}

const BLOCKED_HOST_EXACT = new Set([
  'localhost',
  'localhost.localdomain',
  'metadata.google.internal',
  'metadata',
  'kubernetes.default',
  'kubernetes.default.svc',
]);

const BLOCKED_HOST_SUFFIXES = ['.localhost', '.local', '.internal'];

function isIpv4Literal(host: string): boolean {
  return /^(?:\d{1,3}\.){3}\d{1,3}$/.test(host);
}

function hostnameBlocked(hostname: string): string | null {
  const host = hostname.trim().toLowerCase().replace(/\.$/, '');
  if (!host) return 'empty hostname';
  if (host.startsWith('[') || host.includes(':')) {
    const bare = host.replace(/^\[|\]$/g, '');
    return isBlockedIpv6(bare) ? `blocked private/reserved IPv6: ${bare}` : null;
  }
  if (BLOCKED_HOST_EXACT.has(host)) return `blocked hostname: ${host}`;
  for (const suffix of BLOCKED_HOST_SUFFIXES) {
    if (host.endsWith(suffix)) return `blocked hostname suffix: ${host}`;
  }
  if (isIpv4Literal(host)) {
    return isBlockedIpv4(host) ? `blocked private/reserved IPv4: ${host}` : null;
  }
  // 整数/十六进制等非常规 IPv4 写法经 WHATWG URL 解析后通常会归一为点分十进制；
  // 仍兜底拒绝纯数字 host，避免不同运行时解析差异导致绕过。
  if (/^\d+$/.test(host)) return `blocked numeric hostname: ${host}`;
  return null;
}

export type LinkPreviewUrlGuardResult =
  | { ok: true; url: URL }
  | { ok: false; reason: string };

/**
 * 链接预览抓取目标守卫：只放行公网 http/https + 默认端口（80/443）。
 * 注意：Workers 无法在 connect 前再做 DNS 复核，与 ssrfGuard 同口径拦截明显私网/保留目标。
 */
export function assertSafeLinkPreviewFetchUrl(
  raw: string,
  opts?: { allowPrivate?: boolean },
): LinkPreviewUrlGuardResult {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: 'not a valid URL' };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, reason: 'must use http:// or https:// scheme' };
  }
  if (url.username || url.password) {
    return { ok: false, reason: 'userinfo not allowed' };
  }
  // WHATWG URL 会把默认端口（http:80 / https:443）规范化为空串；有 port 即非常规端口
  if (url.port) {
    return { ok: false, reason: `port ${url.port} not allowed (only 80/443)` };
  }
  if (!opts?.allowPrivate) {
    const blocked = hostnameBlocked(url.hostname);
    if (blocked) return { ok: false, reason: blocked };
  }
  return { ok: true, url };
}

/** 链接末尾常见的标点（中英文），从提取结果里剥掉，避免把句子标点吞进 URL。 */
const TRAILING_URL_PUNCT_RE = /[.,;:!?)\]}>，。；：！？、）】》」』”’]+$/u;
// 中文正文里链接后面常直接跟全角标点/引号（无空格），这些字符在 URL 片段处截断
const URL_IN_TEXT_SOURCE = 'https?:\\/\\/[^\\s<>"\'`，。；：！？、（）【】《》「」『』“”‘’]+';

function trimUrlCandidate(raw: string): string {
  let s = raw.trim();
  // 循环剥离末尾标点与成对括号不匹配的情况（如 (https://x.com/a)）
  for (let i = 0; i < 6; i += 1) {
    const next = s.replace(TRAILING_URL_PUNCT_RE, '');
    if (next === s) break;
    s = next;
  }
  if (s.endsWith(')')) {
    const open = (s.match(/\(/g) ?? []).length;
    const close = (s.match(/\)/g) ?? []).length;
    if (close > open) s = s.replace(/\)+$/, '');
  }
  return s;
}

function isParsableHttpUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return (u.protocol === 'http:' || u.protocol === 'https:') && Boolean(u.hostname);
  } catch {
    return false;
  }
}

/** 提取正文中第一个 http/https 链接；无有效链接返回 null。 */
export function extractFirstLinkUrl(text: string): string | null {
  if (!text) return null;
  const re = new RegExp(URL_IN_TEXT_SOURCE, 'gi');
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const candidate = trimUrlCandidate(m[0]);
    if (candidate.length <= LINK_PREVIEW_URL_MAX && isParsableHttpUrl(candidate)) {
      return candidate;
    }
  }
  return null;
}

export interface TextLinkSegment {
  type: 'text' | 'url';
  value: string;
}

/**
 * 把正文切成文本/URL 片段，供前端安全渲染为可点击链接（纯文本节点，不走 innerHTML）。
 * 未通过 http/https 校验的片段按普通文本处理。
 */
export function splitTextWithLinks(text: string): TextLinkSegment[] {
  if (!text) return [];
  const re = new RegExp(URL_IN_TEXT_SOURCE, 'gi');
  const out: TextLinkSegment[] = [];
  let cursor = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const start = m.index;
    const raw = m[0];
    const trimmed = trimUrlCandidate(raw);
    if (!trimmed) continue;
    if (start > cursor) out.push({ type: 'text', value: text.slice(cursor, start) });
    const trailing = raw.slice(trimmed.length);
    if (trimmed.length <= LINK_PREVIEW_URL_MAX && isParsableHttpUrl(trimmed)) {
      out.push({ type: 'url', value: trimmed });
    } else {
      out.push({ type: 'text', value: trimmed });
    }
    if (trailing) out.push({ type: 'text', value: trailing });
    cursor = start + raw.length;
  }
  if (cursor < text.length) out.push({ type: 'text', value: text.slice(cursor) });
  return out;
}

/** 卡片展示用域名：去掉 www. 前缀；解析失败回落空串。 */
export function linkPreviewDomain(rawUrl: string): string {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    return host.replace(/^www\./, '');
  } catch {
    return '';
  }
}

function cleanText(raw: unknown, maxLen: number): string {
  if (typeof raw !== 'string') return '';
  const collapsed = raw.replace(/\s+/g, ' ').trim();
  if (!collapsed) return '';
  return [...collapsed].slice(0, maxLen).join('');
}

/**
 * 清洗任意来源（远端节点 / KV / D1）的预览元数据：
 * - 接受对象或 JSON 字符串；
 * - url 必须是合法 http/https；
 * - 标题/描述折叠空白并按码点截断；两者都为空则返回 null（没有卡片价值）。
 */
export function normalizeLinkPreview(raw: unknown): LinkPreviewData | null {
  let source: unknown = raw;
  if (typeof source === 'string') {
    const trimmed = source.trim();
    if (!trimmed.startsWith('{')) return null;
    try {
      source = JSON.parse(trimmed);
    } catch {
      return null;
    }
  }
  if (!source || typeof source !== 'object' || Array.isArray(source)) return null;
  const obj = source as Record<string, unknown>;
  if (typeof obj.url !== 'string') return null;
  const url = obj.url.trim();
  if (!url || url.length > LINK_PREVIEW_URL_MAX || !isParsableHttpUrl(url)) return null;
  const title = cleanText(obj.title, LINK_PREVIEW_TITLE_MAX);
  const description = cleanText(obj.description, LINK_PREVIEW_DESCRIPTION_MAX);
  if (!title && !description) return null;
  // 拒绝「只有站点名的空壳预览」：如 x.com 静态页只给 og:title="X"、无描述。
  // 这类卡片没有内容价值，不如让前端退化为普通可点击链接。
  if (!description && title) {
    const host = linkPreviewDomain(url).replace(/[^a-z0-9]/g, '');
    const root = linkPreviewDomain(url).split('.')[0]?.replace(/[^a-z0-9]/g, '') ?? '';
    const compactTitle = title.toLowerCase().replace(/[^a-z0-9]/g, '');
    if (compactTitle && (compactTitle === host || compactTitle === root)) return null;
  }
  return { url, title, description };
}
