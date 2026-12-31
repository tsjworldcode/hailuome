/**
 * NCF-WEB-2：转发确认 + 原帖懒加载。
 */
import { useEffect, useState } from 'preact/hooks';
import { createWorkerBClient, type FeedItem, type PostItem } from '../../lib/api';
import { getOwnerJwt, resolveWorkerAUrl } from '../../lib/auth';
import { resolveWorkerBBaseUrlSync } from '../../lib/deployEnv';
import { readCachedOwnerHandle } from '../../lib/ownerSession';
import { ApiError } from '../../lib/errors';
import { showToast } from '../../lib/toast';
import { t } from '../../lib/i18n';
import { createWorkerAClient } from '../../lib/workerA';
import { getFollowerNodeUrl } from './shared';

export type UsePostRepostArgs = {
  item: FeedItem;
  handle: string;
  isOfficialPost: boolean;
  isRepostCard: boolean;
  onReposted?: () => void;
  /** PUBLIC-SHARE-1：公开分享只读访客读嵌套原帖走无 Token 公开读取（仅 public-read 模式可用） */
  publicReadOnly?: boolean;
};

export function usePostRepost({
  item,
  handle,
  isOfficialPost,
  isRepostCard,
  onReposted,
  publicReadOnly = false,
}: UsePostRepostArgs) {
  const [repostBusy, setRepostBusy] = useState(false);
  const [repostConfirmOpen, setRepostConfirmOpen] = useState(false);
  const [originPost, setOriginPost] = useState<PostItem | null>(null);
  const [originLoading, setOriginLoading] = useState(false);
  const [originUnavailable, setOriginUnavailable] = useState(false);

  // M9-1-5 / REPOST-ORIGIN-PROXY-1：转发帖懒加载嵌套原帖正文。
  // 跨节点原帖不能由浏览器直连远端 Worker B：受保护读档下远端 Worker B 只允许
  // 它自己的 Web Origin（CORS preflight 403）。改走当前节点同源 Worker B
  // `/repost-origin`（Protected 档由 Worker B 转发 Worker A 服务端抓取原帖）。
  useEffect(() => {
    if (!isRepostCard || !item.repost_of) return;
    const repostOf = item.repost_of;
    let cancelled = false;
    setOriginLoading(true);
    setOriginUnavailable(false);
    setOriginPost(null);
    const followerNodeUrl = getFollowerNodeUrl();
    const baseUrl = resolveWorkerBBaseUrlSync() || followerNodeUrl;
    if (!baseUrl) {
      setOriginUnavailable(true);
      setOriginLoading(false);
      return;
    }
    const client = createWorkerBClient({
      baseUrl,
      followerNodeUrl: followerNodeUrl || baseUrl,
      followerHandle: readCachedOwnerHandle(),
    });
    const originRequest = publicReadOnly
      ? client.getRepostOriginPublic(repostOf.node_url, repostOf.post_id)
      : client.getRepostOrigin(repostOf.node_url, repostOf.post_id);
    void originRequest
      .then((post) => {
        if (!cancelled) setOriginPost(post);
      })
      .catch(() => {
        if (!cancelled) setOriginUnavailable(true);
      })
      .finally(() => {
        if (!cancelled) setOriginLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [isRepostCard, item.repost_of?.node_url, item.repost_of?.post_id, publicReadOnly]);

  async function confirmRepost(): Promise<void> {
    if (isOfficialPost || isRepostCard || repostBusy || publicReadOnly) return;
    const baseUrl = await resolveWorkerAUrl();
    const jwt = getOwnerJwt();
    if (!baseUrl || !jwt) {
      setRepostConfirmOpen(false);
      showToast(t('postRepostLoginRequired'), 'error');
      return;
    }
    setRepostBusy(true);
    try {
      const client = createWorkerAClient({ baseUrl, getJwt: () => jwt });
      await client.repostPost({
        origin_node_url: item.node_url,
        origin_post_id: item.post_id,
        origin_author_handle: handle,
      });
      setRepostConfirmOpen(false);
      showToast(t('postRepostSuccess'));
      onReposted?.();
    } catch (err) {
      const msg = err instanceof ApiError ? err.message : t('postRepostFailed');
      showToast(msg, 'error');
    } finally {
      setRepostBusy(false);
    }
  }

  return {
    repostBusy,
    repostConfirmOpen,
    setRepostConfirmOpen,
    originPost,
    originLoading,
    originUnavailable,
    confirmRepost,
  };
}
