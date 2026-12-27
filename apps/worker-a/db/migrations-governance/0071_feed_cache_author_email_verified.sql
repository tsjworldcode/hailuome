-- FEED-AUTHOR-VERIFIED-1：Following feed 展示关注对象认证标记（email_verified）
-- Worker A Cron 拉取关注节点时保存远端帖子自带的 author_email_verified（0/1，默认 0），
-- 经 feed:latest KV 传给 Worker B GET /feed；旧行/未升级远端节点默认未认证。
ALTER TABLE feed_cache ADD COLUMN author_email_verified INTEGER NOT NULL DEFAULT 0;
