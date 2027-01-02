// HOME-AI-CHAT-1：首页 AI 栏客户端（经 Owner Gateway 同源访问 Worker A）
import type { WorkerATransport } from './transport';
import type {
  AiChatConfigResponse,
  AiChatSendInput,
  AiChatSendResponse,
  WorkerAClient,
} from './types';

/** AI 对话单次请求超时：服务端总预算 34s，前端留余量到 45s */
const AI_CHAT_REQUEST_TIMEOUT_MS = 45_000;
const AI_CHAT_CONFIG_TIMEOUT_MS = 15_000;

export function createAiApi(t: WorkerATransport): Pick<WorkerAClient, 'getAiChatConfig' | 'sendAiChat'> {
  return {
    async getAiChatConfig() {
      const data = await t.callWithJwt<{ data: AiChatConfigResponse }>(
        '/api/ai/config',
        undefined,
        AI_CHAT_CONFIG_TIMEOUT_MS,
      );
      return data.data;
    },

    async sendAiChat(input: AiChatSendInput) {
      const body: {
        messages: readonly { role: 'user' | 'assistant'; content: string }[];
        mode?: string;
      } = {
        messages: input.messages,
      };
      if (input.mode) body.mode = input.mode;
      const data = await t.callWithJwt<{ data: AiChatSendResponse }>(
        '/api/ai/chat',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        },
        AI_CHAT_REQUEST_TIMEOUT_MS,
      );
      return data.data;
    },
  };
}
