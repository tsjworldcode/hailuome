-- REMOTE-INTERACTION-PROXY-1：跨节点互动服务端代理的远端粉丝 Token 缓存
-- 每远端节点一行，token 有效期（24h）内复用，避免每次点赞/摘要都重新申领触发对端 60/h 限频；
-- 过期行由 Worker A 现有 Cron 轮转 GC 清理（security_tokens 切片）。

CREATE TABLE IF NOT EXISTS remote_follower_tokens (
  node_url   TEXT PRIMARY KEY,
  token      TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_remote_follower_tokens_expires
  ON remote_follower_tokens (expires_at);
