/**
 * DEFAULT-PEERS-1：默认节点配置解析（仅公开字段：worker_b_url / handle / display_name）。
 *
 * 为避免把运营节点的真实地址与 handle 写进公开仓源码，默认节点列表不硬编码在代码里：
 *   - 私有仓本地/CI：由 apps/worker-a/scripts/default-peers.json 或 GitHub Secret DEFAULT_PEERS_JSON 提供；
 *   - 公开仓部署：由 GitHub Secret DEFAULT_PEERS_JSON 提供；
 *   - 部署脚本 ensure-default-peers.mjs 把列表写入本节点 D1 system_config.default_peers_json，
 *     Worker A Cron 引导与自动同意只读 D1，不在源码里携带任何真实节点字面量。
 */
export interface DefaultPeer {
  readonly worker_b_url: string;
  readonly handle: string;
  readonly display_name: string;
}

export function normalizeDefaultPeerUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, '').toLowerCase();
}

/** 解析并过滤默认节点列表（非法项直接丢弃；最多 20 个，防异常配置拖垮 Cron）。 */
export function parseDefaultPeers(raw: unknown): DefaultPeer[] {
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object' && Array.isArray((raw as { peers?: unknown }).peers)
      ? ((raw as { peers: unknown[] }).peers)
      : [];
  const out: DefaultPeer[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const url = typeof obj.worker_b_url === 'string' ? obj.worker_b_url.trim().replace(/\/+$/, '') : '';
    const handle = typeof obj.handle === 'string' ? obj.handle.trim().toLowerCase() : '';
    const displayName = typeof obj.display_name === 'string' ? obj.display_name.trim().slice(0, 100) : '';
    if (!/^https:\/\/[^\s]+$/i.test(url) || !/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(handle)) continue;
    const key = normalizeDefaultPeerUrl(url) + '\n' + handle;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ worker_b_url: url, handle, display_name: displayName || handle });
    if (out.length >= 20) break;
  }
  return out;
}

export function parseDefaultPeersJson(raw: string | null | undefined): DefaultPeer[] {
  if (!raw) return [];
  try {
    return parseDefaultPeers(JSON.parse(raw.replace(/^\uFEFF/, '')));
  } catch {
    return [];
  }
}

export function findDefaultPeer(peers: readonly DefaultPeer[], raw: string): DefaultPeer | null {
  const normalized = normalizeDefaultPeerUrl(raw);
  if (!normalized) return null;
  return peers.find((p) => normalizeDefaultPeerUrl(p.worker_b_url) === normalized) ?? null;
}

export function isDefaultPeerUrl(peers: readonly DefaultPeer[], raw: string): boolean {
  return findDefaultPeer(peers, raw) !== null;
}
