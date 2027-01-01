-- PRIVACY-LOGIN-RECORD-OFF-1：取消最近登录设备记录并清空既有 IP / 设备数据
-- 1) owner_sessions / owner_login_events 不再写入（代码已停写），这里清理历史行
-- 2) login_attempts 改为只存键控哈希（不再落明文 IP）；历史明文 IP 行清空（当前失败计数归零可接受）
DELETE FROM owner_sessions;
DELETE FROM owner_login_events;
DELETE FROM login_attempts;
