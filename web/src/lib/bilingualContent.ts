/**
 * BILINGUAL-FOLD-1：拆分中英双语帖子正文。
 * 自动新闻格式：中文摘要/评论 + 空行 + English: + 英文摘要/Comment（来源 URL 在英文之后）。
 * 只按行首标记拆分，避免误伤普通正文里的 “English:” 字样；没有中文或没有英文时返回原文不折叠。
 */
export interface BilingualContentParts {
  readonly zh: string;
  readonly en: string;
}

// 与 hailuo-ai-news 的 splitBilingualBody 对齐：支持 English / EN / 英文 + 中英文冒号
const BILINGUAL_MARKER_RE = /(?:^|\n)[ \t]*(?:English|EN|英文)[ \t]*[:：][ \t]*(?:\n|[ \t]*)/i;

export function splitBilingualContent(content: string): BilingualContentParts {
  const text = String(content ?? '').replace(/\r\n?/g, '\n');
  const match = BILINGUAL_MARKER_RE.exec(text);
  if (!match) return { zh: text, en: '' };
  const zh = text.slice(0, match.index).trimEnd();
  const en = text.slice(match.index + match[0].length).trim();
  // 只有确实同时存在中文段和英文段才折叠，避免把普通英文帖或空段误折叠
  if (!zh.trim() || !en) return { zh: text, en: '' };
  return { zh, en };
}
