/**
 * USER-PROFILE-1：他人主页链接构造（/user/?node=<node_url>&handle=<handle 可选>）。
 * 仅站主登录态可访问；数据来自本地关注列表 + 本节点关注流聚合缓存。
 */
export function buildUserProfileHref(
  nodeUrl: string | null | undefined,
  handle?: string | null,
): string {
  const params = new URLSearchParams();
  const node = (nodeUrl ?? '').trim();
  if (node) params.set('node', node);
  const h = (handle ?? '').trim().replace(/^@+/, '');
  if (h) params.set('handle', h);
  const qs = params.toString();
  return qs ? `/user/?${qs}` : '/user/';
}
