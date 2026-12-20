-- LINK-PREVIEW-1：帖子链接预览（展示层派生数据，不参与帖子签名）。
-- 一帖最多一条；url_hash 用于同一 URL 的短时缓存复用，避免重复抓取。
CREATE TABLE IF NOT EXISTS post_link_previews (
  post_id     TEXT PRIMARY KEY,
  url         TEXT NOT NULL,
  url_hash    TEXT NOT NULL,
  title       TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  fetched_at  TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_post_link_previews_url_hash
  ON post_link_previews (url_hash);
