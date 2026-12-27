// M-REFACTOR-1b：帖子
import type { WorkerATransport } from './transport';
import type { WorkerAClient } from './types';
import type { BatchDeletePostsResponse, LocalFeedListResponse, OwnerPost, OwnerPostListResponse, RepostPostResponse } from './types';

/** 后端单次批量软删除上限（与 apps/worker-a/src/routes/posts.ts 对齐） */
const POST_BATCH_DELETE_LIMIT = 50;

/** 帖子 API 方法集 */
export function createPostsApi(t: WorkerATransport): Pick<WorkerAClient, 'getMyPosts' | 'getLocalFeed' | 'createPost' | 'repostPost' | 'updatePost' | 'deletePost' | 'deletePosts'> {
  return {
    async getMyPosts(params) {
      const qs = t.buildQuery({ before: params?.before });
      const data = await t.callWithJwt<{ data: OwnerPostListResponse }>(
        `/api/local/posts${qs}`,
      );
      return data.data;
    },

    async getLocalFeed(params) {
      const qs = t.buildQuery({ cursor: params?.cursor, limit: params?.limit });
      const data = await t.callWithJwt<{ data: LocalFeedListResponse }>(
        `/api/local/feed${qs}`,
      );
      return data.data;
    },

    async createPost(input) {
      const data = await t.callWithJwt<{ data: OwnerPost }>('/api/posts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          content: input.content,
          images: input.images ?? [],
          videos: input.videos ?? [],
        }),
      });
      return data.data;
    },

    async repostPost(input) {
      const body: Record<string, string> = {
        origin_node_url: input.origin_node_url.trim(),
        origin_post_id: input.origin_post_id.trim(),
      };
      if (input.origin_author_handle?.trim()) {
        body.origin_author_handle = input.origin_author_handle.trim();
      }
      const data = await t.callWithJwt<{ data: RepostPostResponse }>('/api/posts/repost', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      return data.data;
    },

    async updatePost(id, content) {
      const data = await t.callWithJwt<{ data: OwnerPost }>(
        `/api/posts/${encodeURIComponent(id)}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ content }),
        },
      );
      return data.data;
    },

    async deletePost(id) {
      await t.callWithJwt<{ ok: true }>(`/api/posts/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      });
    },

    async deletePosts(ids) {
      // 去重并过滤空 id；按后端单次 50 条上限分批，保证 D1 绑定参数不超限
      const uniqueIds = [
        ...new Set(ids.map((id) => id.trim()).filter(Boolean)),
      ];
      const deletedIds: string[] = [];
      for (let i = 0; i < uniqueIds.length; i += POST_BATCH_DELETE_LIMIT) {
        const chunk = uniqueIds.slice(i, i + POST_BATCH_DELETE_LIMIT);
        const data = await t.callWithJwt<{ data: BatchDeletePostsResponse }>(
          '/api/posts/batch-delete',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ids: chunk }),
          },
        );
        deletedIds.push(...data.data.deleted_ids);
      }
      return { deleted_ids: deletedIds, deleted_count: deletedIds.length };
    },

    // ── 关注 ──────────────────────────────────────────────────────
  };
}
