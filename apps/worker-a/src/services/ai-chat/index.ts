/**
 * HOME-AI-CHAT-1：首页 AI 对话服务（Worker A，站主 JWT 专属）。
 *
 * - 用量与频控落 IDENTITY_DB.ai_chat_requests（D1，不写 KV）；
 * - 只接受 3 个白名单模型，auto 模式由 lib/aiChat 路由并在额度不足时降级；
 * - 主模型失败/超时按降级链尝试备选，全部失败返回 AI_UPSTREAM_ERROR；
 * - 日志只记模型 key、耗时、错误名，不打印对话内容或完整报错对象。
 */
import type { Env } from '../../env';
import { resolveIdentityDb } from '../../db/bindings';
import {
  AI_CHAT_MODELS,
  AI_CHAT_MODEL_KEYS,
  aiChatDowngradeChain,
  buildAiChatPromptMessages,
  decideAiChatPlan,
  emptyAiChatUsage,
  estimateNeurons,
  extractAiReply,
  finalizeAiReply,
  isAiChatEnabled,
  isValidAiChatMode,
  resolveAiChatLimits,
  sanitizeAiChatMessages,
  type AiChatErrorCode,
  type AiChatMessage,
  type AiChatModeKey,
  type AiChatModelKey,
  type AiChatUsageSnapshot,
} from '../../lib/aiChat';

/** 单次模型尝试超时（毫秒） */
const AI_CHAT_ATTEMPT_TIMEOUT_MS = 20_000;
/** 整次请求（含降级尝试）总预算，低于前端 45s 请求超时并留余量 */
const AI_CHAT_TOTAL_BUDGET_MS = 34_000;
/** 用量记录保留天数（仅用于账本/频控，过期可清理） */
const AI_CHAT_USAGE_RETENTION_DAYS = 7;

const AI_CHAT_ERROR_MESSAGES: Record<AiChatErrorCode, string> = {
  AI_BAD_REQUEST: '请求参数有误',
  AI_RATE_LIMITED: '发送太频繁，请稍等一分钟再试',
  AI_DAILY_LIMIT: '今日 AI 对话次数已用完，明天再来',
  AI_NEURON_BUDGET: '今日 AI 预估额度已用完，明天再来',
  AI_MODEL_DAILY_LIMIT: '该模型今日额度已用完，请切换自动模式或其他模型',
  AI_UNAVAILABLE: '本节点暂未开启 AI 对话（缺少 Workers AI 绑定或已关闭）',
  AI_UPSTREAM_ERROR: 'AI 模型暂时不可用，请稍后再试',
  AI_CONFIG_FAILED: '读取 AI 配置失败，请稍后再试',
};

function todayUtc(now = new Date()): string {
  return now.toISOString().slice(0, 10);
}

function retentionCutoffDay(now = new Date()): string {
  return new Date(now.getTime() - AI_CHAT_USAGE_RETENTION_DAYS * 86_400_000).toISOString().slice(0, 10);
}

export interface AiChatQuotaSnapshot {
  readonly day_utc: string;
  readonly daily_requests_limit: number;
  readonly daily_requests_used: number;
  readonly daily_requests_remaining: number;
  readonly daily_neurons_limit: number;
  readonly daily_neurons_used: number;
  readonly daily_neurons_remaining: number;
  readonly minute_requests_limit: number;
}

export interface AiChatModelConfig {
  readonly key: AiChatModelKey;
  readonly model: string;
  readonly max_tokens: number;
  readonly daily_cap: number;
  readonly used: number;
  readonly remaining: number;
}

export interface AiChatConfigResponse {
  readonly enabled: boolean;
  readonly default_mode: 'auto';
  readonly modes: ReadonlyArray<{ readonly key: AiChatModeKey; readonly models: readonly AiChatModelKey[] }>;
  readonly models: readonly AiChatModelConfig[];
  readonly quota: AiChatQuotaSnapshot;
}

export interface AiChatSuccessData {
  readonly reply: string;
  readonly model: string;
  readonly model_key: AiChatModelKey;
  readonly mode: AiChatModeKey;
  readonly requested_mode: AiChatModeKey;
  readonly used_fallback: boolean;
  readonly duration_ms: number;
  readonly quota: AiChatQuotaSnapshot;
}

export type AiChatExecuteResult =
  | { readonly ok: true; readonly data: AiChatSuccessData }
  | {
      readonly ok: false;
      readonly status: 400 | 429 | 502 | 503;
      readonly error_code: AiChatErrorCode;
      readonly message: string;
      readonly retry_after_seconds?: number;
    };

function buildQuota(
  limits: { dailyRequests: number; dailyNeurons: number; minuteRequests: number },
  usage: AiChatUsageSnapshot,
  extraRequests = 0,
  extraNeurons = 0,
  now = new Date(),
): AiChatQuotaSnapshot {
  const usedRequests = usage.dayRequests + extraRequests;
  const usedNeurons = usage.dayNeurons + extraNeurons;
  return {
    day_utc: todayUtc(now),
    daily_requests_limit: limits.dailyRequests,
    daily_requests_used: usedRequests,
    daily_requests_remaining: Math.max(0, limits.dailyRequests - usedRequests),
    daily_neurons_limit: limits.dailyNeurons,
    daily_neurons_used: usedNeurons,
    daily_neurons_remaining: Math.max(0, limits.dailyNeurons - usedNeurons),
    minute_requests_limit: limits.minuteRequests,
  };
}

/** 从 IDENTITY_DB 读取今日 / 近 1 分钟用量（只聚合，不读对话内容）。 */
async function readUsage(env: Env, now = new Date()): Promise<AiChatUsageSnapshot> {
  const db = resolveIdentityDb(env);
  const day = todayUtc(now);
  const minuteSince = new Date(now.getTime() - 60_000).toISOString();
  const [dayRows, minuteRow] = await Promise.all([
    db
      .prepare(
        'SELECT model_key, COUNT(*) AS cnt, COALESCE(SUM(neurons_est), 0) AS neurons FROM ai_chat_requests WHERE day_utc = ? GROUP BY model_key',
      )
      .bind(day)
      .all<{ model_key: string; cnt: number; neurons: number }>(),
    db
      .prepare('SELECT COUNT(*) AS cnt FROM ai_chat_requests WHERE created_at >= ?')
      .bind(minuteSince)
      .first<{ cnt: number }>(),
  ]);
  const snapshot = emptyAiChatUsage();
  const byModel: Record<AiChatModelKey, number> = { fast: 0, balanced: 0, strong: 0 };
  let dayRequests = 0;
  let dayNeurons = 0;
  for (const row of dayRows.results ?? []) {
    const cnt = Number(row.cnt) || 0;
    const neurons = Number(row.neurons) || 0;
    dayRequests += cnt;
    dayNeurons += neurons;
    if ((AI_CHAT_MODEL_KEYS as readonly string[]).includes(row.model_key)) {
      byModel[row.model_key as AiChatModelKey] = cnt;
    }
  }
  return {
    ...snapshot,
    dayRequests,
    dayNeurons,
    minuteRequests: Number(minuteRow?.cnt) || 0,
    byModel,
  };
}

async function reserveUsage(
  env: Env,
  modelKey: AiChatModelKey,
  neuronsEst: number,
  now = new Date(),
): Promise<void> {
  const db = resolveIdentityDb(env);
  const createdAt = now.toISOString();
  const day = todayUtc(now);
  // 每次请求顺手清理 7 天前的旧账本行（索引命中，写入量极小）
  await db.batch([
    db.prepare('DELETE FROM ai_chat_requests WHERE day_utc < ?').bind(retentionCutoffDay(now)),
    db
      .prepare(
        'INSERT INTO ai_chat_requests (id, created_at, day_utc, model_key, neurons_est) VALUES (?, ?, ?, ?, ?)',
      )
      .bind(crypto.randomUUID(), createdAt, day, modelKey, neuronsEst),
  ]);
}

/** 调用单个模型（带超时）；失败抛 Error，由调用方决定是否降级。 */
async function callWorkersAiModel(
  env: Env,
  modelKey: AiChatModelKey,
  messages: readonly AiChatMessage[],
  maxTokens: number,
  timeoutMs: number,
): Promise<string> {
  const ai = env.AI;
  if (!ai || typeof ai.run !== 'function') {
    throw new Error('AI_BINDING_MISSING');
  }
  const spec = AI_CHAT_MODELS[modelKey];
  const payload = {
    messages: buildAiChatPromptMessages(messages),
    max_tokens: maxTokens,
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('AI_TIMEOUT')), timeoutMs);
    });
    const raw = await Promise.race([ai.run(spec.model, payload), timeout]);
    const reply = finalizeAiReply(extractAiReply(raw));
    if (!reply) throw new Error('AI_EMPTY_REPLY');
    return reply;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function getAiChatConfig(env: Env): Promise<AiChatConfigResponse> {
  const limits = resolveAiChatLimits(env);
  const usage = await readUsage(env);
  const enabled = isAiChatEnabled(env.AI_CHAT_ENABLED) && Boolean(env.AI);
  return {
    enabled,
    default_mode: 'auto',
    modes: [
      { key: 'auto', models: ['fast', 'balanced', 'strong'] },
      { key: 'fast', models: ['fast'] },
      { key: 'balanced', models: ['balanced'] },
      { key: 'strong', models: ['strong'] },
    ],
    models: AI_CHAT_MODEL_KEYS.map((key) => {
      const spec = AI_CHAT_MODELS[key];
      const used = usage.byModel[key] ?? 0;
      return {
        key,
        model: spec.model,
        max_tokens: spec.maxTokens,
        daily_cap: spec.dailyCap,
        used,
        remaining: Math.max(0, spec.dailyCap - used),
      };
    }),
    quota: buildQuota(limits, usage),
  };
}

export async function executeAiChat(env: Env, body: unknown): Promise<AiChatExecuteResult> {
  const startedAt = Date.now();
  const enabled = isAiChatEnabled(env.AI_CHAT_ENABLED) && Boolean(env.AI);
  if (!enabled) {
    return { ok: false, status: 503, error_code: 'AI_UNAVAILABLE', message: AI_CHAT_ERROR_MESSAGES.AI_UNAVAILABLE };
  }
  const rec = body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
  const rawMode = rec.mode === undefined || rec.mode === null ? 'auto' : rec.mode;
  if (!isValidAiChatMode(rawMode)) {
    return { ok: false, status: 400, error_code: 'AI_BAD_REQUEST', message: 'mode 参数无效' };
  }
  const requestedMode: AiChatModeKey = rawMode;
  const sanitized = sanitizeAiChatMessages(rec.messages);
  if (!sanitized.ok) {
    return { ok: false, status: 400, error_code: sanitized.error_code, message: sanitized.message };
  }
  const messages = sanitized.messages;
  const limits = resolveAiChatLimits(env);

  let usage: AiChatUsageSnapshot;
  try {
    usage = await readUsage(env);
  } catch (err) {
    console.warn('[ai-chat] read usage failed', err instanceof Error ? err.name : 'unknown');
    return { ok: false, status: 503, error_code: 'AI_CONFIG_FAILED', message: AI_CHAT_ERROR_MESSAGES.AI_CONFIG_FAILED };
  }

  const decision = decideAiChatPlan({ requestedMode, messages, usage, limits, enabled });
  if (!decision.ok) {
    return {
      ok: false,
      status: decision.status === 400 ? 400 : decision.status,
      error_code: decision.error_code,
      message: decision.message,
      ...(decision.retryAfterSeconds ? { retry_after_seconds: decision.retryAfterSeconds } : {}),
    };
  }

  // 主模型 + 降级备选（按当前剩余额度过滤过）；任一成功即返回
  const attempts: AiChatModelKey[] = [decision.modelKey, ...decision.fallbackModels];
  let reservedRequests = 0;
  let reservedNeurons = 0;
  for (let i = 0; i < attempts.length; i += 1) {
    const modelKey = attempts[i];
    const elapsed = Date.now() - startedAt;
    const remainingBudget = AI_CHAT_TOTAL_BUDGET_MS - elapsed;
    if (remainingBudget < 3000) break;
    const neuronsEst = i === 0 ? decision.neuronsEst : estimateNeurons(modelKey, messages);
    try {
      await reserveUsage(env, modelKey, neuronsEst);
    } catch (err) {
      console.warn('[ai-chat] reserve usage failed', err instanceof Error ? err.name : 'unknown');
      return { ok: false, status: 503, error_code: 'AI_CONFIG_FAILED', message: AI_CHAT_ERROR_MESSAGES.AI_CONFIG_FAILED };
    }
    reservedRequests += 1;
    reservedNeurons += neuronsEst;
    try {
      const timeoutMs = Math.min(AI_CHAT_ATTEMPT_TIMEOUT_MS, remainingBudget);
      const reply = await callWorkersAiModel(env, modelKey, messages, decision.maxTokens, timeoutMs);
      const spec = AI_CHAT_MODELS[modelKey];
      console.log('[ai-chat] ok', JSON.stringify({ model: modelKey, duration_ms: Date.now() - startedAt, chars: reply.length }));
      return {
        ok: true,
        data: {
          reply,
          model: spec.model,
          model_key: modelKey,
          mode: decision.mode,
          requested_mode: requestedMode,
          used_fallback: i > 0,
          duration_ms: Date.now() - startedAt,
          quota: buildQuota(limits, usage, reservedRequests, reservedNeurons),
        },
      };
    } catch (err) {
      // 不打印原始报错对象，避免上游响应里夹带 prompt/请求细节
      console.warn(
        '[ai-chat] model failed',
        JSON.stringify({ model: modelKey, reason: err instanceof Error ? err.message.slice(0, 60) : 'unknown' }),
      );
    }
  }

  console.warn('[ai-chat] all models failed', JSON.stringify({ requested_mode: requestedMode, duration_ms: Date.now() - startedAt }));
  return { ok: false, status: 502, error_code: 'AI_UPSTREAM_ERROR', message: AI_CHAT_ERROR_MESSAGES.AI_UPSTREAM_ERROR };
}

/** 供路由/测试复用：模式 → 默认模型链（与 decide 内部一致） */
export function describeAiChatRoute(modelKey: AiChatModelKey): readonly AiChatModelKey[] {
  return aiChatDowngradeChain(modelKey);
}
