import OpenAI from 'openai';
import type { RagConfig } from './config';

/**
 * Единственная точка выхода наружу. Своего клиента здесь не изобретается:
 * это официальный SDK. Провайдер из @cognidoc/core не переиспользуется,
 * потому что он завязан на AuthorRole, Budget и Shape — сущности прогона
 * генерации, которых у диалога нет.
 */

export type ChatMessage = { role: 'system' | 'user' | 'assistant'; content: string };

export type CompleteParams = {
  model: string;
  messages: ChatMessage[];
  /** Просить ответ объектом JSON. Эндпоинт может не уметь — тогда пробуем без. */
  json?: boolean;
};

export interface Llm {
  complete(params: CompleteParams): Promise<string>;
  /**
   * Потоковый ответ: `onDelta` вызывается по мере поступления кусков.
   *
   * Нужен ровно там, где ответ больше, чем можно показать сразу: раздел
   * углублённого разбора пишется минутами, и держать читателя перед пустым
   * экраном всё это время — не то же самое, что показывать текст по мере
   * написания.
   */
  stream(params: CompleteParams, onDelta: (text: string) => void): Promise<string>;
}

function isJsonModeRefusal(error: unknown): boolean {
  const status = (error as { status?: number }).status;
  if (status !== 400 && status !== 404 && status !== 422) return false;

  const message = error instanceof Error ? error.message : String(error);

  return message.includes('response_format') || message.includes('json_object');
}

/** Достаёт человеческий текст из чужого формата ошибки. */
function extractMessage(body: string): string {
  try {
    const parsed = JSON.parse(body) as { error?: { message?: string }; detail?: unknown };

    if (typeof parsed.error?.message === 'string') return parsed.error.message;
    if (typeof parsed.detail === 'string') return parsed.detail;
  } catch {
    // Не JSON — отдадим как есть, это всё равно информативнее пустоты.
  }

  return body.slice(0, 300) || 'провайдер не объяснил отказ';
}

/**
 * Приводит ошибку провайдера к формату, который понимает SDK.
 *
 * proxyapi отвечает `{"detail":"Model not supported"}`, а SDK ждёт
 * `{"error":{"message":…}}`; не найдя знакомого поля, он сообщает
 * «400 status code (no body)». Текст причины при этом существует и даже
 * доезжает до клиента — но теряется ровно на границе, из-за чего внятный
 * диагноз «модель не обслуживается этим путём» выглядит как глухой отказ.
 */
const explainingFetch: typeof fetch = async (input, init) => {
  const response = await fetch(input, init);
  if (response.ok) return response;

  const message = extractMessage(await response.text());

  return new Response(JSON.stringify({ error: { message } }), {
    status: response.status,
    statusText: response.statusText,
    headers: { 'Content-Type': 'application/json' },
  });
};

export function createLlm(config: RagConfig): Llm {
  if (!config.apiKey) {
    throw new Error('Не задан OPEN_AI_API_KEY — «Спроси Вики» без ключа работать не может.');
  }

  const client = new OpenAI({
    apiKey: config.apiKey,
    baseURL: config.baseURL,
    timeout: config.requestTimeoutMs,
    fetch: explainingFetch,
  });

  async function call(params: CompleteParams, withJsonMode: boolean): Promise<string> {
    const response = await client.chat.completions.create({
      model: params.model,
      messages: params.messages,
      ...(withJsonMode ? { response_format: { type: 'json_object' as const } } : {}),
    });

    return response.choices[0]?.message?.content ?? '';
  }

  return {
    async complete(params: CompleteParams): Promise<string> {
      try {
        return await call(params, params.json === true);
      } catch (error) {
        if (params.json && isJsonModeRefusal(error)) return call(params, false);
        throw error;
      }
    },

    async stream(params: CompleteParams, onDelta: (text: string) => void): Promise<string> {
      const response = await client.chat.completions.create({
        model: params.model,
        messages: params.messages,
        stream: true,
        ...(params.json ? { response_format: { type: 'json_object' as const } } : {}),
      });

      let text = '';

      for await (const chunk of response) {
        const delta = chunk.choices[0]?.delta?.content ?? '';
        if (!delta) continue;

        text += delta;
        onDelta(delta);
      }

      return text;
    },
  };
}
