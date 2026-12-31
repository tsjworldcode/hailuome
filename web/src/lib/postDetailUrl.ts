/**
 * POST-DETAIL-1：帖子详情页链接构造（/post/?node=<node_url>&id=<post_id>）。
 * node 为空表示本节点帖子；远端帖携带来源节点 Worker B 地址。
 */
export function buildPostDetailHref(nodeUrl: string | null | undefined, postId: string): string {
  const params = new URLSearchParams();
  params.set('id', postId);
  const node = (nodeUrl ?? '').trim();
  if (node) params.set('node', node);
  return `/post/?${params.toString()}`;
}
