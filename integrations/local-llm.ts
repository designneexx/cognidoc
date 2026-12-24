import { createHash } from 'node:crypto';
import {
  combineAbortSignals,
  type ChatProvider,
  type ChatRequest,
  type LlmProvider,
} from '@cognidoc/contracts';
import { completeResponse, stopOf, streamResponse } from './local-llm-response.ts';

export type LocalLlmOptions = {
  baseURL: string;
  model: string;
  timeoutMs?: number;
  /** Передавать исходные роли. Прежний сервер понимает только два поля промпта. */
  messages?: boolean;
};
type Prompt = {
  userPrompt?: string;
  messages?: ChatRequest['messages'];
  systemPrompt?: string;
  model: string;
  max_tokens?: number;
  response_format?: { type: 'json_object' };
};

/** Сервер принимает два prompt-поля; история остаётся в порядке user/assistant. */
function chatPrompt(request: ChatRequest, model: string, messages?: boolean): Prompt {
  const params = {
    model,
    ...(request.maxTokens === undefined ? {} : { max_tokens: request.maxTokens }),
    ...(request.json ? { response_format: { type: 'json_object' as const } } : {}),
  };
  if (messages) return { ...params, messages: request.messages };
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
    ...params,
  };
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
export function createLocalLlm(options: LocalLlmOptions): {
  core: LlmProvider;
  rag: ChatProvider;
} {
  const url = new URL(options.baseURL);
  if (
    url.protocol !== 'http:' ||
    !['127.0.0.1', 'localhost'].includes(url.hostname) ||
    url.href !== url.origin + '/'
  )
    throw new Error('Укажите локальный адрес шлюза HTTP без пути, логина и параметров.');
  url.hostname = '127.0.0.1';
  const baseURL = url.origin;
  const model = options.model?.trim();
  if (!model) throw new Error('В конфиге шлюза не задана модель.');
  const messages = options.messages;
  const timeout = options.timeoutMs ?? 120_000;
  const complete = async (body: Prompt, parent?: AbortSignal) => {
    const { signal, dispose } = combineAbortSignals(AbortSignal.timeout(timeout), parent);
    try {
      const response = await post(`${baseURL}/complete`, body, signal);
      return completeResponse(await response.json(), body.model);
    } finally {
      dispose();
    }
  };
  return {
    core: {
      nodeResearchKey: createHash('sha256')
        .update(JSON.stringify(['local.v2', baseURL, model]))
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
        const result = await complete(chatPrompt(request, model, messages), request.signal);
        return { text: result.text, stop: stopOf(result.finishReason) };
      },
      async stream(request, onDelta) {
        const { signal, dispose } = combineAbortSignals(
          AbortSignal.timeout(timeout),
          request.signal,
        );
        try {
          const response = await post(
            `${baseURL}/stream`,
            chatPrompt(request, model, messages),
            signal,
          );
          return await streamResponse(response, onDelta, signal);
        } finally {
          dispose();
        }
      },
    },
  };
}
