/**
 * HOME-AI-CHAT-1：首页 AI 栏接口（站主 JWT 专属，经 Owner Gateway 同源访问）。
 * - GET  /api/ai/config：返回可用模型、模式与今日剩余额度
 * - POST /api/ai/chat  ：发送对话，Worker A 调 Workers AI 后返回回复与用量
 */
import { Hono } from 'hono';
import type { Env, AppVariables } from '../env';
import {
  executeAiChat,
  getAiChatConfig,
} from '../services/ai-chat';

type AppEnv = { Bindings: Env; Variables: AppVariables };

export const aiChatApp = new Hono<AppEnv>();

/** 站主 AI 响应一律不缓存（含额度用量） */
aiChatApp.use('*', async (c, next) => {
  await next();
  c.header('Cache-Control', 'private, no-store');
  c.header('Vary', 'Authorization');
});

aiChatApp.get('/config', async (c) => {
  try {
    const data = await getAiChatConfig(c.env);
    return c.json({ ok: true, data });
  } catch (err) {
    console.warn('[ai-chat/config] failed', err instanceof Error ? err.name : 'unknown');
    return c.json(
      { ok: false, error_code: 'AI_CONFIG_FAILED', message: '读取 AI 配置失败，请稍后再试' },
      500,
    );
  }
});

aiChatApp.post('/chat', async (c) => {
  let body: unknown = null;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ ok: false, error_code: 'AI_BAD_REQUEST', message: '请求体格式无效' }, 400);
  }
  const result = await executeAiChat(c.env, body);
  if (!result.ok) {
    if (result.retry_after_seconds) {
      c.header('Retry-After', String(result.retry_after_seconds));
    }
    return c.json(
      { ok: false, error_code: result.error_code, message: result.message },
      result.status,
    );
  }
  return c.json({ ok: true, data: result.data });
});
