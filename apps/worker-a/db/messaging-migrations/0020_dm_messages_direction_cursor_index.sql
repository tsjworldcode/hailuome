-- DM-RELIABILITY-B：私信收/发箱列表键集分页索引
-- 查询按 direction 过滤并按 (created_at DESC, message_id DESC) 排序翻页；
-- message_id 为 TEXT 主键，需要显式进入复合索引才能避免额外排序。
CREATE INDEX IF NOT EXISTS idx_dm_messages_direction_created_id
  ON dm_messages (direction, created_at DESC, message_id DESC);
