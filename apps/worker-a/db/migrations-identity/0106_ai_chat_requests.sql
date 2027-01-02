-- HOME-AI-CHAT-1：首页 AI 栏调用 Workers AI 的用量与频控记录
-- 设计：每条请求先写一行（含预估神经元），用于每日总次数 / 每模型次数 / 每分钟频控 / 神经元预算；
--       只记模型与估算值，不保存对话内容或 IP，避免隐私与 KV 写配额问题（D1 写 100k/天）。
CREATE TABLE IF NOT EXISTS ai_chat_requests (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  day_utc TEXT NOT NULL,
  model_key TEXT NOT NULL,
  neurons_est INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_ai_chat_requests_day ON ai_chat_requests(day_utc);
CREATE INDEX IF NOT EXISTS idx_ai_chat_requests_created ON ai_chat_requests(created_at);
