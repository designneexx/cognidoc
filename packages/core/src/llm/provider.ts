import OpenAI from 'openai';
import { AuthorRole, modelFor, type Config } from '../config';
import { Budget, estimateTokens } from '../system/io/budget';
import { stubFromShape, type Shape } from '../system/io/json';
import { warn, step } from '../system/io/logger';

/**
 * Единственная точка выхода наружу. Ни один SystemModel сюда не обращается —
 * граница AuthorModels / SystemModels проходит ровно по этому файлу.
 */

export type CompletionRequest = {
  role: AuthorRole;
  system: string;
  user: string;
  /** Ожидаемая форма ответа. Провайдеру нужна: по ней включается режим JSON. */
  shape: Shape;
  /** Над чем работает автор: `src/llm/provider.ts`, «Инфраструктура», уровень 2. */
  label?: string;
};

/**
 * Ответ вместе с обстоятельствами. Одного текста мало: обрыв по длине выглядит
 * в тексте так же, как отказ отвечать структурой, а лечится совсем иначе.
 */
export type CompletionResult = {
  text: string;
  /** 'stop' | 'length' | иное, что вернул провайдер. */
  finishReason: string;
  model: string;
  /** Провайдер отказался от режима JSON и запрос ушёл без него. */
  jsonModeRefused?: boolean;
  /** Фактический расход; без него ядро оценивает число токенов по тексту. */
  usage?: { promptTokens: number; completionTokens: number };
};

export interface Provider {
  complete(request: CompletionRequest): Promise<CompletionResult>;
}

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

export function createProvider(config: Config, budget: Budget): Provider {
  if (config.provider) {
    const provider = config.provider;
    return {
      async complete(request) {
        budget.assertAvailable();
        const result = await provider.complete(request);
        budget.record({
          promptTokens: result.usage?.promptTokens ?? estimateTokens(request.system + request.user),
          completionTokens: result.usage?.completionTokens ?? estimateTokens(result.text),
        });
        if (!result.text || !result.text.trim()) throw new Error('Модель вернула пустой ответ');
        return result;
      },
    };
  }

  if (!config.apiKey) {
    throw new Error(
      'Не задан ключ. Пропишите OPEN_AI_API_KEY в .env или запустите с флагом --dry.',
    );
  }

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

  async function complete(request: CompletionRequest): Promise<CompletionResult> {
    budget.assertAvailable();
    const model = modelFor(config, request.role);
    // Писателю режим JSON противопоказан: он пишет markdown, а не структуру.
    const wantsJson = request.shape.kind !== 'string';

    let lastError: unknown;

    for (let attempt = 1; attempt <= config.maxRetries; attempt++) {
      const jsonMode = wantsJson && jsonModeAvailable;

      try {
        const completion = await client.chat.completions.create({
          model,
          messages: [
            { role: 'system', content: request.system },
            { role: 'user', content: request.user },
          ],
          ...(jsonMode ? { response_format: { type: 'json_object' as const } } : {}),
        });

        const choice = completion.choices[0];
        const content = choice?.message?.content;

        budget.record({
          promptTokens:
            completion.usage?.prompt_tokens ?? estimateTokens(request.system + request.user),
          completionTokens: completion.usage?.completion_tokens ?? estimateTokens(content ?? ''),
        });

        if (!content || !content.trim()) throw new Error('Модель вернула пустой ответ');

        return {
          text: content,
          finishReason: choice?.finish_reason ?? 'unknown',
          model,
          ...(wantsJson && !jsonMode ? { jsonModeRefused: true } : {}),
        };
      } catch (error) {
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
        await sleep(delay);
      }
    }

    const reason = lastError instanceof Error ? lastError.message : String(lastError);
    throw new Error(
      `${describe(request)}: модель ${model} не ответила за ${config.maxRetries} попыток — ${reason}. ` +
        `Разбор этого места будет пропущен, остальное продолжится.`,
    );
  }

  return { complete };
}

/** Роль и то, над чем она работала: без этого сообщение не привязано ни к чему. */
function describe(request: CompletionRequest): string {
  return request.label ? `${request.role} · ${request.label}` : request.role;
}

/**
 * Провайдер для --dry: строит валидную по схеме заглушку и не тратит ни токена.
 * Нужен, чтобы проверять каркас — слои, порядок, кэш, бюджет — бесплатно.
 */
export function createDryProvider(): Provider {
  return {
    async complete(request) {
      step(`dry: ${describe(request)} (${request.user.length} симв. промпта)`);
      return {
        text: JSON.stringify(stubFromShape(request.shape, request.role)),
        finishReason: 'stop',
        model: 'dry',
      };
    },
  };
}
