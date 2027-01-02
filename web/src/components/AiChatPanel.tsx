/** @jsxImportSource preact */
/**
 * HOME-AI-CHAT-1：首页 AI 栏对话面板。
 *
 * - 配置与额度来自 Worker A `/api/ai/config`（通过 Owner Gateway 同源访问）；
 * - 对话只保存在本机 localStorage，清空即删；
 * - 自动模式由服务端按问题分配模型，也允许用户手动选 快速/均衡/深度；
 * - 隐私提示：消息会发给 Cloudflare Workers AI 处理。
 */
import type { VNode } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { RotateCcw, Send, Sparkles, Trash2 } from 'lucide-preact';
import { ApiError, getErrorMessage } from '../lib/errors';
import { getOwnerJwt, getWorkerAUrl } from '../lib/auth';
import { createWorkerAClient } from '../lib/workerA';
import type {
  AiChatConfigResponse,
  AiChatModeKey,
  AiChatSendResponse,
} from '../lib/workerA/types';
import { t } from '../lib/i18n';
import { ConfirmDialog } from './ConfirmDialog';

export const AI_CHAT_STORAGE_KEY = 'hailuo:ai-chat';
const MAX_STORED_MESSAGES = 40;
/** 送给服务端的历史消息上限（服务端还会再裁剪到 12 条 / 6000 字） */
const MAX_SEND_MESSAGES = 12;

export interface AiChatEntry {
  readonly role: 'user' | 'assistant';
  readonly content: string;
  /** 助手回复使用的模型 ID（仅展示） */
  readonly model?: string;
  readonly durationMs?: number;
  readonly usedFallback?: boolean;
}

interface StoredChatState {
  readonly messages: readonly AiChatEntry[];
  readonly mode: AiChatModeKey;
}

const MODE_KEYS: readonly AiChatModeKey[] = [
  'auto',
  'fast',
  'balanced',
  'strong',
  'qwen',
  'glm',
];

function isModeKey(v: unknown): v is AiChatModeKey {
  return typeof v === 'string' && (MODE_KEYS as readonly string[]).includes(v);
}

/** 读取本机保存的对话与模式；损坏/不可用时静默回落空对话。 */
export function readStoredAiChat(): StoredChatState {
  if (typeof window === 'undefined') return { messages: [], mode: 'auto' };
  try {
    const raw = window.localStorage.getItem(AI_CHAT_STORAGE_KEY);
    if (!raw) return { messages: [], mode: 'auto' };
    const parsed = JSON.parse(raw) as { messages?: unknown; mode?: unknown } | null;
    const mode = isModeKey(parsed?.mode) ? parsed.mode : 'auto';
    const messages: AiChatEntry[] = [];
    if (Array.isArray(parsed?.messages)) {
      for (const item of parsed.messages) {
        if (!item || typeof item !== 'object') continue;
        const rec = item as Record<string, unknown>;
        if (rec.role !== 'user' && rec.role !== 'assistant') continue;
        if (typeof rec.content !== 'string') continue;
        const content = rec.content.trim();
        if (!content) continue;
        messages.push({
          role: rec.role,
          content: content.slice(0, 8000),
          ...(typeof rec.model === 'string' ? { model: rec.model.slice(0, 120) } : {}),
          ...(typeof rec.durationMs === 'number' && Number.isFinite(rec.durationMs)
            ? { durationMs: rec.durationMs }
            : {}),
          ...(rec.usedFallback === true ? { usedFallback: true } : {}),
        });
      }
    }
    return { messages: messages.slice(-MAX_STORED_MESSAGES), mode };
  } catch {
    return { messages: [], mode: 'auto' };
  }
}

function writeStoredAiChat(messages: readonly AiChatEntry[], mode: AiChatModeKey): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(
      AI_CHAT_STORAGE_KEY,
      JSON.stringify({ messages: messages.slice(-MAX_STORED_MESSAGES), mode }),
    );
  } catch {
    /* localStorage 不可用时仅本次会话保留 */
  }
}

function clearStoredAiChat(): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.removeItem(AI_CHAT_STORAGE_KEY);
  } catch {
    /* ignore */
  }
}

function modeLabel(mode: AiChatModeKey): string {
  switch (mode) {
    case 'auto':
      return t('aiModeAuto');
    case 'fast':
      return t('aiModeFast');
    case 'balanced':
      return t('aiModeBalanced');
    case 'strong':
      return t('aiModeStrong');
    case 'qwen':
      return t('aiModeQwen');
    case 'glm':
      return t('aiModeGlm');
  }
}

function modeDesc(mode: AiChatModeKey): string {
  switch (mode) {
    case 'auto':
      return t('aiModeAutoDesc');
    case 'fast':
      return t('aiModeFastDesc');
    case 'balanced':
      return t('aiModeBalancedDesc');
    case 'strong':
      return t('aiModeStrongDesc');
    case 'qwen':
      return t('aiModeQwenDesc');
    case 'glm':
      return t('aiModeGlmDesc');
  }
}

function resolveErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof ApiError) return getErrorMessage(err.body, fallback);
  return fallback;
}

interface AiChatPanelProps {
  /** 独立 /ai/ 页使用：不套 Timeline tabpanel 的 id / role / aria-labelledby */
  readonly standalone?: boolean;
}

export function AiChatPanel({ standalone = false }: AiChatPanelProps = {}): VNode {
  const initial = useRef<StoredChatState | null>(null);
  if (initial.current === null) initial.current = readStoredAiChat();

  const [messages, setMessages] = useState<readonly AiChatEntry[]>(initial.current.messages);
  const [mode, setMode] = useState<AiChatModeKey>(initial.current.mode);
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [config, setConfig] = useState<AiChatConfigResponse | null>(null);
  const [configLoading, setConfigLoading] = useState(true);
  const [configError, setConfigError] = useState<string | null>(null);
  const [clearOpen, setClearOpen] = useState(false);
  const endRef = useRef<HTMLDivElement | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // 持久化本机对话
  useEffect(() => {
    writeStoredAiChat(messages, mode);
  }, [messages, mode]);

  // 读取服务端 AI 配置与今日额度
  async function refreshConfig(): Promise<void> {
    const baseUrl = getWorkerAUrl();
    if (!baseUrl) {
      setConfigError(t('aiConfigFailed', undefined, { message: t('aiUnavailable') }));
      setConfigLoading(false);
      return;
    }
    try {
      const client = createWorkerAClient({ baseUrl, getJwt: () => getOwnerJwt() });
      const cfg = await client.getAiChatConfig();
      if (!mountedRef.current) return;
      setConfig(cfg);
      setConfigError(null);
    } catch (err) {
      if (!mountedRef.current) return;
      setConfigError(
        t('aiConfigFailed', undefined, { message: resolveErrorMessage(err, t('aiUnknownError')) }),
      );
    } finally {
      if (mountedRef.current) setConfigLoading(false);
    }
  }

  useEffect(() => {
    void refreshConfig();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 新消息/发送状态变化时滚动到底部
  useEffect(() => {
    endRef.current?.scrollIntoView({ block: 'end' });
  }, [messages.length, sending, errorMsg]);

  function applyQuotaFromResponse(data: AiChatSendResponse): void {
    setConfig((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        quota: data.quota,
        models: prev.models.map((m) =>
          m.key === data.model_key
            ? { ...m, used: m.used + 1, remaining: Math.max(0, m.remaining - 1) }
            : m,
        ),
      };
    });
  }

  async function requestReply(history: readonly AiChatEntry[]): Promise<void> {
    if (sending) return;
    setSending(true);
    setErrorMsg(null);
    const baseUrl = getWorkerAUrl();
    if (!baseUrl) {
      setErrorMsg(t('aiSendFailed', undefined, { message: t('aiUnavailable') }));
      setSending(false);
      return;
    }
    const payloadMessages = history
      .filter((m) => m.role === 'user' || m.role === 'assistant')
      .slice(-MAX_SEND_MESSAGES)
      .map((m) => ({ role: m.role, content: m.content }));
    try {
      const client = createWorkerAClient({ baseUrl, getJwt: () => getOwnerJwt() });
      const data = await client.sendAiChat({ messages: payloadMessages, mode });
      if (!mountedRef.current) return;
      applyQuotaFromResponse(data);
      setMessages((prev) => [
        ...prev,
        {
          role: 'assistant',
          content: data.reply,
          model: data.model,
          durationMs: data.duration_ms,
          ...(data.used_fallback ? { usedFallback: true } : {}),
        },
      ]);
    } catch (err) {
      if (!mountedRef.current) return;
      setErrorMsg(
        t('aiSendFailed', undefined, { message: resolveErrorMessage(err, t('aiUnknownError')) }),
      );
      // 429 等额度错误时刷新一下额度显示
      if (err instanceof ApiError && err.status === 429) void refreshConfig();
    } finally {
      if (mountedRef.current) setSending(false);
    }
  }

  function handleSend(): void {
    const text = input.trim();
    if (!text || sending) return;
    const userEntry: AiChatEntry = { role: 'user', content: text };
    const next: AiChatEntry[] = [...messages, userEntry].slice(-MAX_STORED_MESSAGES);
    setMessages(next);
    setInput('');
    void requestReply(next);
  }

  function handleRetry(): void {
    if (sending || messages.length === 0) return;
    const last = messages[messages.length - 1];
    if (!last || last.role !== 'user') return;
    void requestReply(messages);
  }

  function handleClear(): void {
    setMessages([]);
    setErrorMsg(null);
    clearStoredAiChat();
    setClearOpen(false);
  }

  const quota = config?.quota;
  const modelByKey = new Map((config?.models ?? []).map((m) => [m.key, m]));
  const enabled = config?.enabled === true;
  const canSend = enabled && !sending && input.trim().length > 0;
  const lastEntry = messages.length > 0 ? messages[messages.length - 1] : null;
  const canRetry = !sending && errorMsg !== null && lastEntry?.role === 'user';

  return (
    <section
      id={standalone ? 'ai-chat-page' : 'timeline-feed-panel'}
      role={standalone ? 'region' : 'tabpanel'}
      aria-labelledby={standalone ? undefined : 'feed-tab-ai'}
      aria-label={standalone ? t('aiPanelTitle') : undefined}
      class="flex min-h-[calc(100dvh-190px)] flex-1 flex-col md:min-h-[calc(100dvh-130px)]"
    >
      {/* 头部：标题、隐私提示、清空 */}
      <div class="flex items-start justify-between gap-3 border-b border-[#eff3f4] px-4 py-3 dark:border-[#2f3336]">
        <div class="min-w-0">
          <h2 class="flex items-center gap-1.5 text-[17px] font-extrabold text-zinc-900 dark:text-zinc-50">
            <Sparkles size={17} aria-hidden="true" class="text-sky-600 dark:text-sky-400" />
            <span>{t('aiPanelTitle')}</span>
          </h2>
          <p class="mt-1 text-xs leading-5 text-zinc-500 dark:text-zinc-400">{t('aiPanelSubtitle')}</p>
        </div>
        <button
          type="button"
          class="inline-flex shrink-0 items-center gap-1 rounded-full border border-zinc-200 px-3 py-1.5 text-xs font-medium text-zinc-700 transition hover:bg-zinc-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-600 disabled:cursor-not-allowed disabled:opacity-50 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-900"
          disabled={messages.length === 0 || sending}
          onClick={() => setClearOpen(true)}
        >
          <Trash2 size={14} aria-hidden="true" />
          <span>{t('aiClear')}</span>
        </button>
      </div>

      {/* 模型模式选择 + 今日额度 */}
      <div class="border-b border-[#eff3f4] px-4 py-3 dark:border-[#2f3336]">
        <div class="flex flex-wrap items-center gap-1.5" role="radiogroup" aria-label={t('aiModeAria')}>
          {MODE_KEYS.map((m) => {
            const active = mode === m;
            const remaining = m === 'auto' ? null : modelByKey.get(m)?.remaining ?? null;
            const chipCls = active
              ? 'bg-accent-strong text-accent-contrast'
              : 'border border-zinc-200 text-zinc-700 hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-900';
            return (
              <button
                key={m}
                type="button"
                role="radio"
                aria-checked={active ? 'true' : 'false'}
                title={modeDesc(m)}
                class={`inline-flex items-center gap-1 rounded-full px-3 py-1.5 text-xs font-semibold transition focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-600 ${chipCls}`}
                onClick={() => setMode(m)}
              >
                <span>{modeLabel(m)}</span>
                {remaining !== null && (
                  <span class={active ? 'text-accent-contrast/80' : 'text-zinc-500 dark:text-zinc-400'}>
                    {t('aiModeRemaining', undefined, { remaining })}
                  </span>
                )}
              </button>
            );
          })}
        </div>
        <p class="mt-2 text-xs text-zinc-500 dark:text-zinc-400">{modeDesc(mode)}</p>
        <div class="mt-1.5 flex flex-wrap items-center justify-between gap-2 text-xs text-zinc-500 dark:text-zinc-400">
          <span>
            {configLoading
              ? t('aiConfigLoading')
              : quota
                ? t('aiQuota', undefined, {
                    remaining: quota.daily_requests_remaining,
                    limit: quota.daily_requests_limit,
                  })
                : ''}
          </span>
          <span class="text-[11px]">{t('aiPrivacyNote')}</span>
        </div>
        {configError && (
          <p role="alert" class="mt-2 rounded-lg bg-rose-50 px-3 py-2 text-xs text-rose-800 dark:bg-rose-500/10 dark:text-rose-200">
            {configError}
          </p>
        )}
        {!configLoading && config && !enabled && (
          <p role="status" class="mt-2 rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:bg-amber-500/10 dark:text-amber-100">
            {t('aiUnavailable')}
          </p>
        )}
      </div>

      {/* 消息列表 */}
      <div class="flex-1 space-y-3 px-4 py-4" aria-live="polite">
        {messages.length === 0 && !sending && (
          <div class="mx-auto mt-8 max-w-sm rounded-2xl border border-dashed border-zinc-200 px-5 py-8 text-center dark:border-zinc-700">
            <Sparkles size={26} aria-hidden="true" class="mx-auto text-sky-600 dark:text-sky-400" />
            <p class="mt-3 text-base font-semibold text-zinc-900 dark:text-zinc-100">{t('aiEmptyTitle')}</p>
            <p class="mt-2 text-sm leading-6 text-zinc-500 dark:text-zinc-400">{t('aiEmptyBody')}</p>
          </div>
        )}
        {messages.map((entry, idx) => {
          const isUser = entry.role === 'user';
          return (
            <div key={`${idx}-${entry.role}`} class={`flex flex-col ${isUser ? 'items-end' : 'items-start'}`}>
              <span class="sr-only">{isUser ? t('aiUserLabel') : t('aiAssistantLabel')}</span>
              <div
                class={
                  isUser
                    ? 'max-w-[88%] whitespace-pre-wrap break-words rounded-2xl rounded-tr-md bg-accent-strong px-4 py-2.5 text-[15px] leading-6 text-accent-contrast'
                    : 'max-w-[92%] whitespace-pre-wrap break-words rounded-2xl rounded-tl-md border border-[#eff3f4] bg-zinc-50 px-4 py-2.5 text-[15px] leading-6 text-zinc-900 dark:border-[#2f3336] dark:bg-zinc-900 dark:text-zinc-100'
                }
              >
                {entry.content}
              </div>
              {!isUser && entry.model && (
                <p class="mt-1 px-1 text-[11px] text-zinc-500 dark:text-zinc-400">
                  {t('aiReplyMeta', undefined, {
                    model: entry.model,
                    seconds: ((entry.durationMs ?? 0) / 1000).toFixed(1),
                  })}
                  {entry.usedFallback ? ` · ${t('aiUsedFallback')}` : ''}
                </p>
              )}
            </div>
          );
        })}
        {sending && (
          <div class="flex items-start">
            <div class="inline-flex items-center gap-1.5 rounded-2xl rounded-tl-md border border-[#eff3f4] bg-zinc-50 px-4 py-3 text-sm text-zinc-500 dark:border-[#2f3336] dark:bg-zinc-900 dark:text-zinc-400">
              <span class="sr-only">{t('aiSending')}</span>
              <span class="h-1.5 w-1.5 animate-bounce rounded-full bg-zinc-400 motion-reduce:animate-none" style={{ animationDelay: '0ms' }} />
              <span class="h-1.5 w-1.5 animate-bounce rounded-full bg-zinc-400 motion-reduce:animate-none" style={{ animationDelay: '120ms' }} />
              <span class="h-1.5 w-1.5 animate-bounce rounded-full bg-zinc-400 motion-reduce:animate-none" style={{ animationDelay: '240ms' }} />
              <span class="ml-1">{t('aiSending')}</span>
            </div>
          </div>
        )}
        {errorMsg && (
          <div role="alert" class="rounded-2xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-900 dark:border-rose-500/40 dark:bg-rose-500/10 dark:text-rose-200">
            <p>{errorMsg}</p>
            {canRetry && (
              <button
                type="button"
                class="mt-2 inline-flex items-center gap-1 rounded-full bg-danger-strong px-3 py-1.5 text-xs font-semibold text-accent-contrast transition hover:bg-danger-strong-hover focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-600"
                onClick={handleRetry}
              >
                <RotateCcw size={13} aria-hidden="true" />
                <span>{t('aiRetry')}</span>
              </button>
            )}
          </div>
        )}
        <div ref={endRef} />
      </div>

      {/* 输入区（贴底） */}
      <form
        class="sticky bottom-0 z-10 border-t border-[#eff3f4] bg-white/95 px-4 py-3 backdrop-blur-md dark:border-[#2f3336] dark:bg-black/90"
        onSubmit={(e) => {
          e.preventDefault();
          handleSend();
        }}
      >
        <div class="flex items-end gap-2">
          <textarea
            aria-label={t('aiInputLabel')}
            placeholder={t('aiInputPlaceholder')}
            rows={2}
            maxLength={2000}
            value={input}
            disabled={!enabled && !configLoading}
            class="hailuo-input min-h-[46px] max-h-40 flex-1 resize-none rounded-2xl px-4 py-2.5 text-[15px] leading-6"
            onInput={(e) => setInput((e.currentTarget as HTMLTextAreaElement).value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
                e.preventDefault();
                handleSend();
              }
            }}
          />
          <button
            type="submit"
            disabled={!canSend}
            class="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-accent-strong text-accent-contrast transition hover:bg-accent-strong-hover focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-600 disabled:cursor-not-allowed disabled:opacity-50"
            aria-label={t('aiSend')}
            title={t('aiSend')}
          >
            <Send size={18} aria-hidden="true" />
          </button>
        </div>
      </form>

      <ConfirmDialog
        open={clearOpen}
        title={t('aiClearTitle')}
        body={t('aiClearBody')}
        confirmLabel={t('aiClearConfirm')}
        cancelLabel={t('aiCancel')}
        confirmClassName="rounded-full bg-danger-strong px-4 py-2 text-sm font-semibold text-accent-contrast shadow-sm transition hover:bg-danger-strong-hover disabled:cursor-wait disabled:opacity-70"
        onCancel={() => setClearOpen(false)}
        onConfirm={handleClear}
      />
    </section>
  );
}
