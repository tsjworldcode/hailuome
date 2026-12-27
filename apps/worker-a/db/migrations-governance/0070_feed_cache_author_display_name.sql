-- FEED-AUTHOR-DISPLAY-1：Following feed 展示关注对象昵称（display_name）
-- Cron 拉取关注节点时把 follows.followed_display_name / 远端 author_display_name 写入 feed_cache，
-- 经 feed:latest KV 传给 Worker B GET /feed；旧行无昵称时由前端回落 handle。
ALTER TABLE feed_cache ADD COLUMN author_display_name TEXT;
