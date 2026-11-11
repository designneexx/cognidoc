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
  /**
   * Потолок ответа в токенах.
   *
   * Без него провайдер режет ответ по своему умолчанию — обычно задолго до
   * того, как модель допишет план. Обрыв неотличим от отказа модели: JSON
   * не закрывается, и весь ответ теряется целиком.
   */
  maxTokens?: number;
};

/**
 * Чем закончился ответ.
 *
 * `stop` — модель дописала; `length` — упёрлась в потолок вывода, и текст
 * оборван. Различать обязательно: обрыв можно исправить повторным запросом
 * с меньшим куском, а «модель не смогла» — нет.
 */
export type StopReason = 'stop' | 'length' | 'unknown';

export type CompleteResult = { text: string; stop: StopReason };

export interface Llm {
  complete(params: CompleteParams): Promise<string>;
  /** Полный ответ вместе с тем, чем он закончился: текст и причина остановки. */
  completeFull(params: CompleteParams): Promise<CompleteResult>;
  /**
   * Потоковый ответ: `onDelta` вызывается по мере поступления кусков.
   *
   * Нужен ровно там, где ответ больше, чем можно показать сразу: раздел
   * углублённого разбора пишется минутами, и держать читателя перед пустым
   * экраном всё это время — не то же самое, что показывать текст по мере
   * написания.
   */
  stream(params: CompleteParams, onDelta: (text: string) => void): Promise<CompleteResult>;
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

  /** Потолок ответа: один и тот же для полного и потокового вызова. */
  function limitOf(
    params: CompleteParams,
  ): { max_completion_tokens: number } | Record<string, never> {
    return params.maxTokens && params.maxTokens > 0
      ? { max_completion_tokens: params.maxTokens }
      : {};
  }

  function stopOf(reason: string | null | undefined): StopReason {
    if (reason === 'length') return 'length';
    if (reason === 'stop' || reason === null || reason === undefined) return 'stop';

    return 'unknown';
  }

  async function call(params: CompleteParams, withJsonMode: boolean): Promise<CompleteResult> {
    const response = await client.chat.completions.create({
      model: params.model,
      messages: params.messages,
      ...limitOf(params),
      ...(withJsonMode ? { response_format: { type: 'json_object' as const } } : {}),
    });

    const choice = response.choices[0];

    return {
      text: choice?.message?.content ?? '',
      stop: stopOf(choice?.finish_reason),
    };
  }

  return {
    async complete(params: CompleteParams): Promise<string> {
      try {
        return (await call(params, params.json === true)).text;
      } catch (error) {
        if (params.json && isJsonModeRefusal(error)) return (await call(params, false)).text;
        throw error;
      }
    },

    async completeFull(params: CompleteParams): Promise<CompleteResult> {
      try {
        return await call(params, params.json === true);
      } catch (error) {
        if (params.json && isJsonModeRefusal(error)) return call(params, false);
        throw error;
      }
    },

    async stream(params: CompleteParams, onDelta: (text: string) => void): Promise<CompleteResult> {
      const response = await client.chat.completions.create({
        model: params.model,
        messages: params.messages,
        stream: true,
        ...limitOf(params),
        ...(params.json ? { response_format: { type: 'json_object' as const } } : {}),
      });

      let text = '';
      let stop: StopReason = 'unknown';

      for await (const chunk of response) {
        const choice = chunk.choices[0];
        const delta = choice?.delta?.content ?? '';

        if (choice?.finish_reason) stop = stopOf(choice.finish_reason);
        if (!delta) continue;

        text += delta;
        onDelta(delta);
      }

      return { text, stop: stop === 'unknown' ? 'stop' : stop };
    },
  };
}
