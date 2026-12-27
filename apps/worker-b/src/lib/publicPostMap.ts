/**
 * NCF-2E：Worker B 公开帖子 / feed 行 → API DTO 映射（无 Hono Context）。
 */
import type { LinkPreview, PostKind, RepostOf } from '@hailuo/shared-types';
import { normalizeLinkPreview } from '@hailuo/shared-utils';
import type { Env } from '../env.d';

/** POSTS_CACHE_KV['posts:latest'] 本节点帖子 */
export interface PostRow {
  id: string;
  content: string;
  sig: string;
  image_keys: string;
  /** VIDEO-1：posts.video_keys JSON（旧缓存行可能缺省） */
  video_keys?: string;
  created_at: string;
  post_kind?: string;
  repost_of_node_url?: string | null;
  repost_of_post_id?: string | null;
  repost_of_author_handle?: string | null;
  /** LINK-PREVIEW-1：KV 缓存行里的链接预览（对象或 JSON 字符串） */
  link_preview?: unknown;
}

/** POSTS_CACHE_KV['feed:latest'] 聚合条目 */
export interface FeedRow {
  id: string;
  node_url: string;
  content: string;
  sig: string;
  image_urls: string;
  post_id: string;
  created_at: string;
  author_handle?: string | null;
  /** FEED-AUTHOR-DISPLAY-1：关注对象展示昵称（旧缓存行缺省时前端回落 handle） */
  author_display_name?: string | null;
  /** FEED-AUTHOR-VERIFIED-1：关注对象认证标记（仅 true 时写入，旧行/未升级远端默认未认证） */
  author_email_verified?: boolean | null;
  post_kind?: string;
  repost_of_json?: string | null;
  /** LINK-PREVIEW-1：远端帖子预览 JSON（发帖节点抓取并清洗后透传） */
  link_preview_json?: string | null;
}

export interface PublicPostItem {
  id: string;
  content: string;
  sig: string;
  image_urls: string[];
  video_urls: string[];
  created_at: string;
  node_url?: string;
  post_id?: string;
  source_type?: 'official';
  author_handle?: string;
  /** FEED-AUTHOR-DISPLAY-1：作者昵称（display_name），无昵称时字段省略由前端回落 handle */
  author_display_name?: string;
  /** FEED-AUTHOR-VERIFIED-1：作者认证标记（公开档案 email_verified），仅 true 时下发 */
  author_email_verified?: boolean;
  post_kind?: PostKind;
  repost_of?: RepostOf | null;
  /** LINK-PREVIEW-1：链接预览（无链接 / 抓取失败时省略） */
  link_preview?: LinkPreview | null;
}

const DEFAULT_REGISTRY_URL = 'https://hailuo-registry.allovo.eu.org';

function stripTrailingSlash(value: string): string {
  return value.replace(/\/+$/, '');
}

export function resolveRegistryUrl(env: Env): string {
  return stripTrailingSlash(env.REGISTRY_URL?.trim() || DEFAULT_REGISTRY_URL);
}

export function isRegistryOfficialFeedRow(row: FeedRow, env: Env): boolean {
  return stripTrailingSlash(row.node_url) === resolveRegistryUrl(env);
}

export function compareCreatedAtDesc(
  a: Pick<PublicPostItem, 'created_at'>,
  b: Pick<PublicPostItem, 'created_at'>,
): number {
  return b.created_at.localeCompare(a.created_at);
}

/** 解析 image_keys / image_urls JSON，失败回落空数组 */
export function parseImageKeys(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as string[]) : [];
  } catch {
    return [];
  }
}

export function buildRepostOfFromRow(post: PostRow): RepostOf | null {
  if (post.post_kind !== 'repost' || !post.repost_of_node_url || !post.repost_of_post_id) {
    return null;
  }
  return {
    node_url: post.repost_of_node_url,
    post_id: post.repost_of_post_id,
    author_handle: post.repost_of_author_handle?.trim() || 'unknown',
  };
}

export interface PublicPostAuthor {
  handle?: string;
  display_name?: string;
  email_verified?: boolean;
}

export function localPostToPublicItem(
  post: PostRow,
  origin: string,
  author?: PublicPostAuthor,
): PublicPostItem {
  const repostOf = buildRepostOfFromRow(post);
  const linkPreview = normalizeLinkPreview(post.link_preview);
  const authorHandle = author?.handle?.trim();
  const authorDisplayName = author?.display_name?.trim();
  const item: PublicPostItem = {
    id: post.id,
    content: post.content,
    sig: post.sig,
    image_urls: parseImageKeys(post.image_keys).map((k) => `${origin}/img/${k}`),
    video_urls: parseImageKeys(post.video_keys ?? '[]').map((k) => `${origin}/img/${k}`),
    created_at: post.created_at,
    ...(authorHandle ? { author_handle: authorHandle } : {}),
    ...(authorDisplayName ? { author_display_name: authorDisplayName } : {}),
    ...(author?.email_verified === true ? { author_email_verified: true } : {}),
    ...(linkPreview ? { link_preview: linkPreview } : {}),
  };
  if (repostOf) {
    return { ...item, post_kind: 'repost', repost_of: repostOf };
  }
  return { ...item, post_kind: 'original', repost_of: null };
}

export function buildRepostOfFromFeedRow(row: FeedRow): RepostOf | null {
  if (row.post_kind !== 'repost' || !row.repost_of_json) return null;
  try {
    const parsed = JSON.parse(row.repost_of_json) as {
      node_url?: string;
      post_id?: string;
      author_handle?: string;
    };
    if (!parsed.node_url || !parsed.post_id) return null;
    return {
      node_url: parsed.node_url,
      post_id: parsed.post_id,
      author_handle: parsed.author_handle?.trim() || 'unknown',
    };
  } catch {
    return null;
  }
}

export function feedRowToPublicItem(row: FeedRow, env: Env): PublicPostItem {
  const repostOf = buildRepostOfFromFeedRow(row);
  const linkPreview = normalizeLinkPreview(row.link_preview_json);
  const item: PublicPostItem = {
    id: row.id,
    node_url: row.node_url,
    post_id: row.post_id,
    ...(isRegistryOfficialFeedRow(row, env) ? { source_type: 'official' as const } : {}),
    author_handle: row.author_handle ?? undefined,
    ...(row.author_display_name?.trim() ? { author_display_name: row.author_display_name.trim() } : {}),
    ...(row.author_email_verified === true ? { author_email_verified: true } : {}),
    content: row.content,
    sig: row.sig,
    image_urls: parseImageKeys(row.image_urls),
    video_urls: [],
    created_at: row.created_at,
    ...(linkPreview ? { link_preview: linkPreview } : {}),
  };
  if (repostOf) {
    return { ...item, post_kind: 'repost', repost_of: repostOf };
  }
  return { ...item, post_kind: 'original', repost_of: null };
}

export function officialFeedRowToPublicItem(row: FeedRow): PublicPostItem {
  const linkPreview = normalizeLinkPreview(row.link_preview_json);
  return {
    id: row.id,
    node_url: row.node_url,
    post_id: row.post_id,
    // 官方公告必须显式打标，前端据此禁用「不感兴趣」
    source_type: 'official',
    content: row.content,
    sig: row.sig,
    image_urls: parseImageKeys(row.image_urls),
    video_urls: [],
    created_at: row.created_at,
    ...(linkPreview ? { link_preview: linkPreview } : {}),
  };
}
