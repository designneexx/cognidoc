import { createHash } from 'node:crypto';
import type { ChatProvider, ChatRequest, LlmProvider } from '@cognidoc/contracts';
import { completeResponse, stopOf, streamResponse } from './local-llm-response.ts';

export type LocalLlmOptions = {
  baseURL?: string;
  model?: string;
  timeoutMs?: number;
};
type Prompt = {
  userPrompt: string;
  systemPrompt?: string;
  model: string;
  max_tokens?: number;
  response_format?: { type: 'json_object' };
};

/** Сервер принимает два prompt-поля; история остаётся в порядке user/assistant. */
function chatPrompt(request: ChatRequest, model: string): Prompt {
  const conversation = request.messages.filter((message) => message.role !== 'system');
  const userPrompt =
    conversation.length === 1 && conversation[0]?.role === 'user'
      ? conversation[0].content
      : conversation
          .map(
            (message) =>
              `${message.role === 'assistant' ? 'ASSISTANT' : 'USER'}:\n${message.content}`,
          )
          .join('\n\n');
  return {
    userPrompt,
    systemPrompt: request.messages
      .filter((message) => message.role === 'system')
      .map((message) => message.content)
      .join('\n\n'),
    model: request.model || model,
    ...(request.maxTokens === undefined ? {} : { max_tokens: request.maxTokens }),
    ...(request.json ? { response_format: { type: 'json_object' } } : {}),
  };
}

function requestSignal(timeout: number, signal?: AbortSignal): AbortSignal {
  const deadline = AbortSignal.timeout(timeout);
  return signal ? AbortSignal.any([signal, deadline]) : deadline;
}

async function post(url: string, body: Prompt, signal: AbortSignal): Promise<Response> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
    redirect: 'error',
  });
  if (!response.ok) {
    const detail = (await response.text()).slice(0, 500);
    throw new Error(`Локальный LLM: HTTP ${response.status} ${detail}`);
  }
  return response;
}

/** Оба порта используют только заданный сервер, без запасного внешнего провайдера. */
export function createLocalLlm(options: LocalLlmOptions = {}): {
  core: LlmProvider;
  rag: ChatProvider;
} {
  const baseURL = (options.baseURL ?? 'http://localhost:3000').replace(/\/$/, '');
  const model = options.model ?? 'gpt-4o-mini';
  const timeout = options.timeoutMs ?? 120_000;
  const complete = async (body: Prompt, signal?: AbortSignal) => {
    const response = await post(`${baseURL}/complete`, body, requestSignal(timeout, signal));
    return completeResponse(await response.json(), body.model);
  };
  return {
    core: {
      nodeResearchKey: createHash('sha256')
        .update(JSON.stringify(['local.v1', baseURL, model]))
        .digest('hex'),
      async complete(request) {
        return complete(
          {
            userPrompt: request.user,
            systemPrompt: request.system,
            model,
            ...(request.maxTokens === undefined ? {} : { max_tokens: request.maxTokens }),
            ...(request.json ? { response_format: { type: 'json_object' } } : {}),
          },
          request.signal,
        );
      },
    },
    rag: {
      async complete(request) {
        const result = await complete(chatPrompt(request, model), request.signal);
        return { text: result.text, stop: stopOf(result.finishReason) };
      },
      async stream(request, onDelta) {
        const signal = requestSignal(timeout, request.signal);
        const response = await post(`${baseURL}/stream`, chatPrompt(request, model), signal);
        return streamResponse(response, onDelta, signal);
      },
    },
  };
}
