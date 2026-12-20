-- LINK-PREVIEW-1：关注流缓存透传远端帖子自带的链接预览（JSON：url/title/description）。
-- 只透传发帖节点已抓取并清洗过的预览，不在读帖时抓取外部网页。
ALTER TABLE feed_cache ADD COLUMN link_preview_json TEXT;
