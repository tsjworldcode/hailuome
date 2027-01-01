/**
 * FEED-DELETE-FRESH-1：For you 合并时，本节点帖子以站主 D1 直读结果为权威。
 *
 * 背景：public-read 模式下 Worker B `/posts` 有 60s 边缘/浏览器缓存，Worker A 删帖后
 * Worker B 列表可能短暂仍带已删帖；Timeline 已经额外从 Worker A D1 取了站主本人的
 * 最新帖子，因此首屏合并时应把「本节点但不在 D1 活跃列表里的旧条目」滤掉。
 *
 * 只过滤本节点来源（node_url 命中本节点地址）且不在 ownerLocalItems 中的条目；
 * 关注的其他节点帖子与官方公告原样保留。
 */
import type { FeedItem } from './api';

function normalizeNodeUrl(url: string): string {
  return String(url ?? '').trim().replace(/\/+$/, '');
}

export function filterStaleOwnFeedItems(
  items: readonly FeedItem[],
  ownerLocalItems: readonly FeedItem[],
  localNodeUrls: readonly string[],
): readonly FeedItem[] {
  const localNodes = new Set(
    localNodeUrls.map(normalizeNodeUrl).filter((url) => url.length > 0),
  );
  if (localNodes.size === 0) return items;
  const activeOwnIds = new Set(ownerLocalItems.map((item) => item.post_id));
  return items.filter((item) => {
    if (item.source_type === 'official') return true;
    if (!localNodes.has(normalizeNodeUrl(item.node_url))) return true;
    return activeOwnIds.has(item.post_id);
  });
}
