import type { LlmRequest, LlmResponse } from '@cognidoc/contracts';
import OpenAI from 'openai';
import { abortable, isAbortError, throwIfAborted } from '../system/io/abort';
import type { Budget } from '../system/io/budget';
import { warn } from '../system/io/logger';
import { assertFitsWindow, reserveFor } from './contextWindow';

type ProviderConfig = {
  apiKey: string;
  baseURL: string;
  model: string;
  /** Окно модели в токенах. Ноль — без ограничения. */
  contextTokens: number;
  requestTimeoutMs: number;
  maxRetries: number;
};

const RETRYABLE_STATUS = new Set([408, 409, 425, 429, 500, 502, 503, 504]);

function isRetryable(error: unknown): boolean {
  if (error instanceof Error && error.name === 'AbortError') return true;
  const status = (error as { status?: number }).status;
  return status !== undefined && RETRYABLE_STATUS.has(status);
}

/** Эндпоинт не понимает response_format. Признак — 400 с упоминанием поля. */
function isJsonModeRefusal(error: unknown): boolean {
  const status = (error as { status?: number }).status;
  if (status !== 400 && status !== 404 && status !== 422) return false;
  const message = error instanceof Error ? error.message : String(error);
  return /response_format|json_object/i.test(message);
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Достаёт человеческий текст из чужого формата ошибки. */
function extractMessage(body: string): string {
  try {
    const parsed = JSON.parse(body) as { error?: { message?: string }; detail?: unknown };

    if (typeof parsed.error?.message === 'string') return parsed.error.message;
    if (typeof parsed.detail === 'string') return parsed.detail;
  } catch {
    // Не JSON — вернём как есть, это всё равно информативнее пустоты.
  }

  return body.slice(0, 300) || 'провайдер не объяснил отказ';
}

/**
 * Приводит ошибку провайдера к формату, который понимает SDK.
 *
 * Совместимые с OpenAI шлюзы отвечают по-своему: proxyapi присылает
 * `{"detail":"Model not supported"}`, а SDK ищет `{"error":{"message":…}}` и,
 * не найдя, сообщает «400 status code (no body)». Причина отказа при этом
 * пришла и лежит в теле — теряется она ровно здесь. Разница существенная:
 * «модель не обслуживается этим эндпоинтом» лечится одной строкой в .env,
 * а «400 без тела» выглядит как неисправность и уводит искать её не там.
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

function describe(request: LlmRequest): string {
  return request.label ?? 'запрос';
}

export function createOpenAiProvider(
  config: ProviderConfig,
  budget: Budget,
): {
  complete(request: LlmRequest, authorRetry?: boolean): Promise<LlmResponse>;
} {
  const client = new OpenAI({
    apiKey: config.apiKey,
    baseURL: config.baseURL,
    timeout: config.requestTimeoutMs,
    maxRetries: 0, // повторы ведём сами, чтобы учитывать бюджет и логировать
    fetch: explainingFetch,
  });

  /**
   * Режим JSON — главное средство против ответа прозой вместо структуры.
   * Не всякий совместимый эндпоинт его знает, поэтому при первом отказе
   * выключаем на весь прогон, а не бьёмся на каждом вызове.
   */
  let jsonModeAvailable = true;
  let completionTokenParameter = false;

  async function complete(request: LlmRequest, authorRetry?: boolean): Promise<LlmResponse> {
    throwIfAborted(request.signal);
    budget.assertAvailable();
    /**
     * Проверка стоит непосредственно перед отправкой: бюджет прогона её не
     * заменяет, а провайдер отказывает на всём запросе сразу, не объясняя,
     * какая часть не влезла.
     */
    assertFitsWindow({
      contextTokens: config.contextTokens,
      system: request.system,
      user: request.user,
      label: describe(request),
      model: config.model,
    });

    const wantsJson = request.json;
    const reserved = reserveFor(config.contextTokens);
    const maxTokens =
      reserved > 0 ? Math.min(request.maxTokens ?? reserved, reserved) : request.maxTokens;

    let lastError: unknown;
    let retry: 'author' | 'transport' | undefined = authorRetry ? 'author' : undefined;

    for (let attempt = 1; attempt <= config.maxRetries; attempt++) {
      throwIfAborted(request.signal);
      const jsonMode = wantsJson && jsonModeAvailable;

      try {
        // Смена параметров тоже отправляет новый HTTP-запрос, хотя attempt не растёт.
        budget.observer?.sent(request.role, request.label, retry);
        retry = 'transport';
        const completion = await client.chat.completions.create(
          {
            model: config.model,
            messages: [
              { role: 'system', content: request.system },
              { role: 'user', content: request.user },
            ],
            ...(jsonMode ? { response_format: { type: 'json_object' as const } } : {}),
            ...(maxTokens
              ? completionTokenParameter
                ? { max_completion_tokens: maxTokens }
                : { max_tokens: maxTokens }
              : {}),
          },
          { signal: request.signal },
        );
        throwIfAborted(request.signal);

        const choice = completion.choices[0];
        const content = choice?.message?.content;

        const usage = completion.usage
          ? {
              promptTokens: completion.usage.prompt_tokens,
              completionTokens: completion.usage.completion_tokens,
            }
          : undefined;
        budget.recordCompletion(request, content ?? '', usage);

        return {
          // Разборщик автора решает, как повторить пустой структурный ответ.
          text: content ?? '',
          finishReason: choice?.finish_reason ?? 'unknown',
          model: config.model,
          ...(wantsJson && !jsonMode ? { jsonModeRefused: true } : {}),
          usage,
        };
      } catch (error) {
        throwIfAborted(request.signal);
        if (isAbortError(error)) throw error;
        const status = (error as { status?: number }).status;
        const message = error instanceof Error ? error.message : String(error);
        if (
          !completionTokenParameter &&
          maxTokens &&
          [400, 422].includes(status ?? 0) &&
          message.includes('max_tokens')
        ) {
          completionTokenParameter = true;
          attempt--;
          continue;
        }
        // Отказ от режима JSON — не сбой запроса: повторяем тот же запрос без него.
        if (jsonMode && isJsonModeRefusal(error)) {
          jsonModeAvailable = false;
          warn(
            `Провайдер не принимает response_format: json_object — режим JSON выключен ` +
              `на весь прогон. Форму ответа теперь держит только промпт, ` +
              `битого JSON станет больше.`,
          );
          attempt--;
          continue;
        }

        lastError = error;
        const reason = error instanceof Error ? error.message : String(error);

        if (attempt === config.maxRetries || !isRetryable(error)) break;

        const delay = 500 * 2 ** (attempt - 1);
        warn(
          `${describe(request)}: запрос не дошёл (${reason}). ` +
            `Ошибка из тех, что проходят со второго раза, — повторяю через ${delay}ms ` +
            `(попытка ${attempt + 1} из ${config.maxRetries}).`,
        );
        await abortable(sleep(delay), request.signal);
      }
    }

    const reason = lastError instanceof Error ? lastError.message : String(lastError);
    throw new Error(
      `${describe(request)}: модель ${config.model} не ответила за ${config.maxRetries} попыток — ${reason}. ` +
        `Разбор этого места будет пропущен, остальное продолжится.`,
    );
  }

  return { complete };
}
