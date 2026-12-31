/**
 * NCF-WEB-2：点赞 / 回复 / 互动摘要。
 */
import { useEffect, useState } from 'preact/hooks';
import {
  createWorkerBClient,
  type InteractionSummary,
  type PostReply,
} from '../../lib/api';
import { readCachedOwnerHandle } from '../../lib/ownerSession';
import { resolvePublicWorkerBBaseUrlSync, resolveWorkerBBaseUrlSync } from '../../lib/deployEnv';
import { showToast } from '../../lib/toast';
import { t } from '../../lib/i18n';
import { getFollowerNodeUrl, REPLY_MAX_LENGTH } from './shared';

export type UsePostInteractionsArgs = {
  isOfficialPost: boolean;
  interactionNodeUrl: string;
  interactionPostId: string;
  /** PUBLIC-SHARE-1：公开分享只读访客不拉互动摘要、不提交互动（避免匿名触发 Token/写请求） */
  disabled?: boolean;
};

function normalizeNodeOrigin(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return '';
  try {
    return new URL(trimmed).origin.toLowerCase();
  } catch {
    return trimmed.replace(/\/+$/, '').toLowerCase();
  }
}

/** 远端帖返回目标节点 URL，本节点帖返回 undefined（走原同节点互动路径）。 */
function resolveRemoteInteractionNodeUrl(interactionNodeUrl: string): string | undefined {
  const target = normalizeNodeOrigin(interactionNodeUrl);
  if (!target) return undefined;
  const localPublic = normalizeNodeOrigin(resolvePublicWorkerBBaseUrlSync());
  if (localPublic && target === localPublic) return undefined;
  if (typeof window !== 'undefined' && target === normalizeNodeOrigin(window.location.origin)) {
    return undefined;
  }
  return interactionNodeUrl;
}

export function usePostInteractions({
  isOfficialPost,
  interactionNodeUrl,
  interactionPostId,
  disabled = false,
}: UsePostInteractionsArgs) {
  const [interactionSummary, setInteractionSummary] = useState<InteractionSummary | null>(null);
  const [interactionBusy, setInteractionBusy] = useState(false);
  const [replyOpen, setReplyOpen] = useState(false);
  const [replyText, setReplyText] = useState('');
  const [replies, setReplies] = useState<readonly PostReply[]>([]);
  const [replyBusy, setReplyBusy] = useState(false);

  const likeCount = interactionSummary?.like_count ?? 0;
  const replyCount = interactionSummary?.reply_count ?? 0;
  const likedByMe = interactionSummary?.liked_by_me === true;

  function interactionClient() {
    // 本地互动也统一走当前节点 API 基址（生产为 Pages 同源代理）；远端帖由接口层拼 remote 路径
    const baseUrl =
      resolveWorkerBBaseUrlSync() || getFollowerNodeUrl() || interactionNodeUrl;
    return createWorkerBClient({
      baseUrl,
      followerNodeUrl: getFollowerNodeUrl(),
      followerHandle: readCachedOwnerHandle(),
    });
  }

  useEffect(() => {
    if (isOfficialPost || disabled) return;
    let cancelled = false;
    const remoteNodeUrl = resolveRemoteInteractionNodeUrl(interactionNodeUrl);
    void interactionClient()
      .getInteractionSummary(interactionPostId, remoteNodeUrl)
      .then((summary) => {
        if (!cancelled) setInteractionSummary(summary);
      })
      .catch(() => {
        // 互动摘要失败不影响帖子阅读；按钮保持 0 计数。
      });
    return () => {
      cancelled = true;
    };
  }, [isOfficialPost, interactionNodeUrl, interactionPostId]);

  async function toggleLike(): Promise<void> {
    if (isOfficialPost || disabled) return;
    if (interactionBusy) return;
    setInteractionBusy(true);
    const remoteNodeUrl = resolveRemoteInteractionNodeUrl(interactionNodeUrl);
    try {
      const summary = likedByMe
        ? await interactionClient().unlikePost(interactionPostId, remoteNodeUrl)
        : await interactionClient().likePost(interactionPostId, remoteNodeUrl);
      setInteractionSummary(summary);
    } catch (err) {
      showToast(err instanceof Error ? err.message : t('postLikeFailed'), 'error');
    } finally {
      setInteractionBusy(false);
    }
  }

  async function openReplies(): Promise<void> {
    if (isOfficialPost || disabled) return;
    const nextOpen = !replyOpen;
    setReplyOpen(nextOpen);
    if (!nextOpen || replies.length > 0) return;
    const remoteNodeUrl = resolveRemoteInteractionNodeUrl(interactionNodeUrl);
    try {
      const data = await interactionClient().listReplies(
        interactionPostId,
        { limit: 5 },
        remoteNodeUrl,
      );
      setReplies(data.items);
    } catch {
      // 回复列表读取失败不阻断输入；提交后仍会刷新摘要。
    }
  }

  async function submitReply(): Promise<void> {
    if (isOfficialPost || disabled) return;
    if (replyBusy) return;
    const content = replyText.trim();
    if (!content) return;
    if ([...content].length > REPLY_MAX_LENGTH) {
      showToast(t('postReplyTooLong', undefined, { max: REPLY_MAX_LENGTH }), 'error');
      return;
    }
    setReplyBusy(true);
    const remoteNodeUrl = resolveRemoteInteractionNodeUrl(interactionNodeUrl);
    try {
      const data = await interactionClient().replyToPost(
        interactionPostId,
        content,
        remoteNodeUrl,
      );
      setInteractionSummary(data.summary);
      setReplies((prev) => [data.reply, ...prev].slice(0, 5));
      setReplyText('');
      setReplyOpen(true);
    } catch (err) {
      showToast(err instanceof Error ? err.message : t('postReplyFailed'), 'error');
    } finally {
      setReplyBusy(false);
    }
  }

  return {
    likeCount,
    replyCount,
    likedByMe,
    interactionBusy,
    replyOpen,
    replyText,
    setReplyText,
    replies,
    replyBusy,
    toggleLike,
    openReplies,
    submitReply,
  };
}
