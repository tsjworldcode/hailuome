/**
 * VIDEO-1：媒体 Range 请求解析（R2 / B2 / Filebase 视频播放拖动进度条）。
 * 仅支持单段 `bytes=start-end` / `bytes=start-` / `bytes=-suffix`，其余返回 null 走完整响应。
 */
export type ParsedByteRange =
  | { readonly kind: 'offset'; readonly offset: number; readonly length?: number }
  | { readonly kind: 'suffix'; readonly suffix: number };

export function parseByteRangeHeader(header: string | null | undefined): ParsedByteRange | null {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m) return null;
  const [, rawStart = '', rawEnd = ''] = m;
  if (rawStart === '' && rawEnd === '') return null;
  try {
    if (rawStart === '') {
      const suffix = Number(rawEnd);
      if (!Number.isFinite(suffix) || suffix <= 0) return null;
      return { kind: 'suffix', suffix };
    }
    const offset = Number(rawStart);
    if (!Number.isFinite(offset) || offset < 0) return null;
    const end = rawEnd === '' ? undefined : Number(rawEnd);
    if (end !== undefined && (!Number.isFinite(end) || end < offset)) return null;
    return end === undefined
      ? { kind: 'offset', offset }
      : { kind: 'offset', offset, length: end - offset + 1 };
  } catch {
    return null;
  }
}

/** 从上游（B2/Filebase/R2）过滤可安全透传的媒体响应头 */
export function pickSafeMediaHeaders(upstream: Headers): Headers {
  const out = new Headers();
  for (const name of [
    'Content-Type',
    'Content-Length',
    'Content-Range',
    'Accept-Ranges',
    'ETag',
    'Last-Modified',
  ] as const) {
    const value = upstream.get(name);
    if (value) out.set(name, value);
  }
  return out;
}
