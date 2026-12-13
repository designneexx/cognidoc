import type {
  ChatMessage as PortMessage,
  ChatProvider,
  ChatRequest,
  ChatStopReason,
  CustomLlmProvider,
  CustomLlmRequest,
  CustomLlmResponse,
} from '@cognidoc/contracts';
import OpenAI from 'openai';
import { abortable } from './chat/control';
import type { RagConfig } from './config';
import { assertFitsWindow, reserveFor } from './context-window';

/**
 * Единственная точка выхода наружу. Своего клиента здесь не изобретается:
 * это официальный SDK. Провайдер из @cognidoc/core не переиспользуется,
 * потому что он завязан на AuthorRole, Budget и Shape — сущности прогона
 * генерации, которых у диалога нет.
 */

export type ChatMessage = { role: 'system' | 'user' | 'assistant'; content: string };

export type CompleteParams = {
  signal?: AbortSignal;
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

/**
 * Провайдер не знает поля запроса.
 *
 * Шлюзы отвечают по-разному: «unrecognized request argument supplied:
 * max_tokens», «unknown field», «Unsupported parameter». Общее — 400 и имя
 * поля в тексте. Такой отказ лечится не повтором, а отказом от поля.
 */
function isUnknownParam(error: unknown, field: string): boolean {
  const status = (error as { status?: number }).status;
  if (status !== 400 && status !== 422) return false;

  const message = error instanceof Error ? error.message : String(error);

  return message.toLowerCase().includes(field.toLowerCase());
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

/**
 * Адаптер пользовательского провайдера к внутреннему `Llm`.
 *
 * Разница только в форме: снаружи сообщения и потолок ответа, внутри — те же
 * сообщения и `stop`. Провайдер, не умеющий поток, не отказ: текст придёт
 * одним куском, и разговор останется работоспособным.
 */
function adapterOf(provider: ChatProvider, config: RagConfig): Llm {
  const requestOf = (params: CompleteParams): ChatRequest => {
    assertFitsWindow({
      contextTokens: config.contextTokens,
      messages: params.messages,
      maxTokens: params.maxTokens,
      label: params.model,
    });

    return {
      model: params.model,
      messages: params.messages.map((message): PortMessage => ({
        role: message.role,
        content: message.content,
      })),
      ...(params.json === undefined ? {} : { json: params.json }),
      ...(params.maxTokens === undefined ? {} : { maxTokens: params.maxTokens }),
      ...(params.signal ? { signal: params.signal } : {}),
    };
  };

  const stopOf = (stop: ChatStopReason | undefined): StopReason => stop ?? 'stop';

  return {
    async complete(params): Promise<string> {
      return (await provider.complete(requestOf(params))).text;
    },

    async completeFull(params): Promise<CompleteResult> {
      const response = await provider.complete(requestOf(params));

      return { text: response.text, stop: stopOf(response.stop) };
    },

    async stream(params, onDelta): Promise<CompleteResult> {
      if (!provider.stream) {
        // Не поток, но и не тупик: ответ отдаётся целиком одним куском.
        const response = await provider.complete(requestOf(params));
        if (response.text) onDelta(response.text);

        return { text: response.text, stop: stopOf(response.stop) };
      }

      const response = await provider.stream(requestOf(params), onDelta);

      return { text: response.text, stop: stopOf(response.stop) };
    },
  };
}

/**
 * Адаптер единого пользовательского провайдера.
 *
 * Потока в контракте нет: ответ приходит одним куском. Это не отказ —
 * разговор остаётся работоспособным, а раздел просто появляется целиком.
 * Проверка окна стоит здесь же: провайдер может быть чужим, но окно у модели
 * то же, и запрос сверх него не должен уходить никуда.
 */
function adapterOfCustom(config: RagConfig, provider: CustomLlmProvider): Llm {
  const requestOf = (params: CompleteParams): CustomLlmRequest => {
    assertFitsWindow({
      contextTokens: config.contextTokens,
      messages: params.messages,
      maxTokens: params.maxTokens,
      label: params.model,
    });

    return {
      text: params.messages.map((message) => message.content).join('\n\n'),
      messages: params.messages,
      model: params.model,
      ...(params.json === undefined ? {} : { json: params.json }),
      ...(params.maxTokens && params.maxTokens > 0 ? { maxTokens: params.maxTokens } : {}),
      module: 'rag',
      ...(params.signal ? { signal: params.signal } : {}),
    };
  };

  const resultOf = (response: CustomLlmResponse): CompleteResult => ({
    text: response.text,
    stop: customStop(response.finishReason),
  });

  return {
    async complete(params): Promise<string> {
      return (await provider.complete(requestOf(params))).text;
    },

    async completeFull(params): Promise<CompleteResult> {
      return resultOf(await provider.complete(requestOf(params)));
    },

    async stream(params, onDelta): Promise<CompleteResult> {
      const response = await provider.complete(requestOf(params));
      if (response.text) onDelta(response.text);

      return resultOf(response);
    },
  };
}

function customStop(reason: string | undefined): StopReason {
  if (reason === 'length') return 'length';
  if (reason === undefined || reason === 'stop') return 'stop';

  return 'unknown';
}

function createRawLlm(
  config: RagConfig,
  custom?: ChatProvider,
  customLlm?: CustomLlmProvider,
): Llm {
  // Свой провайдер работает от своего ключа: требовать OPEN_AI_API_KEY от
  // того, кто ходит не в OpenAI, значит заставлять его завести фиктивный ключ.
  // Старый порт важнее нового: у того, кто уже подключил `provider`, поведение
  // не должно измениться молча.
  if (custom) return adapterOf(custom, config);
  if (customLlm) return adapterOfCustom(config, customLlm);

  if (!config.apiKey) {
    throw new Error('Не задан OPEN_AI_API_KEY — «Спроси Вики» без ключа работать не может.');
  }

  const client = new OpenAI({
    apiKey: config.apiKey,
    baseURL: config.baseURL,
    timeout: config.requestTimeoutMs,
    fetch: explainingFetch,
  });

  type ApiOptions = {
    max_tokens?: number;
    max_completion_tokens?: number;
    response_format?: { type: 'json_object' };
  };

  /** Меняем имя параметра, сохраняя резерв ответа. Каждый вариант проверяется один раз. */
  async function openCompatible<T>(
    params: CompleteParams,
    open: (options: ApiOptions) => Promise<T>,
  ): Promise<T> {
    let limit: 'max_tokens' | 'max_completion_tokens' | undefined =
      params.maxTokens && params.maxTokens > 0 ? 'max_tokens' : undefined;
    let json = params.json === true;
    for (let attempt = 0; attempt < 4; attempt++) {
      params.signal?.throwIfAborted();
      try {
        return await open({
          ...(limit ? { [limit]: params.maxTokens } : {}),
          ...(json ? { response_format: { type: 'json_object' } as const } : {}),
        });
      } catch (error) {
        params.signal?.throwIfAborted();
        if (limit && isUnknownParam(error, limit)) {
          if (limit === 'max_tokens') limit = 'max_completion_tokens';
          else if (config.contextTokens > 0)
            throw new Error(
              'Провайдер не поддерживает max_tokens и max_completion_tokens. Не удалось задать резерв ответа для настроенного окна модели.',
            );
          else limit = undefined;
        } else if (json && isJsonModeRefusal(error)) json = false;
        else throw error;
      }
    }
    throw new Error('Не удалось согласовать формат запроса с провайдером');
  }

  function stopOf(reason: string | null | undefined): StopReason {
    if (reason === 'length') return 'length';
    if (reason === 'stop' || reason === null || reason === undefined) return 'stop';

    return 'unknown';
  }

  async function call(params: CompleteParams): Promise<CompleteResult> {
    assertFitsWindow({
      contextTokens: config.contextTokens,
      messages: params.messages,
      maxTokens: params.maxTokens,
      label: params.model,
    });

    params.signal?.throwIfAborted();
    const response = await openCompatible(params, (options) =>
      client.chat.completions.create(
        { model: params.model, messages: params.messages, ...options },
        { signal: params.signal },
      ),
    );

    const choice = response.choices[0];

    return {
      text: choice?.message?.content ?? '',
      stop: stopOf(choice?.finish_reason),
    };
  }

  return {
    async complete(params: CompleteParams): Promise<string> {
      return (await call(params)).text;
    },

    async completeFull(params: CompleteParams): Promise<CompleteResult> {
      return call(params);
    },

    /** Поток согласует параметры тем же способом, сохраняя ограничение вывода. */
    async stream(params: CompleteParams, onDelta: (text: string) => void): Promise<CompleteResult> {
      assertFitsWindow({
        contextTokens: config.contextTokens,
        messages: params.messages,
        maxTokens: params.maxTokens,
        label: params.model,
      });

      const response = await openCompatible(params, (options) =>
        client.chat.completions.create(
          {
            model: params.model,
            messages: params.messages,
            stream: true,
            ...options,
          },
          { signal: params.signal },
        ),
      );

      let text = '';
      let stop: StopReason = 'unknown';

      for await (const chunk of response) {
        params.signal?.throwIfAborted();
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

/** Сигнал передаётся транспорту; отменённые ответы пользовательского клиента не публикуются. */
export function createLlm(
  config: RagConfig,
  custom?: ChatProvider,
  customLlm?: CustomLlmProvider,
): Llm {
  const llm = createRawLlm(config, custom, customLlm);
  const bounded = (params: CompleteParams): CompleteParams => {
    const reserve = reserveFor(config.contextTokens);
    return reserve > 0 && !(params.maxTokens && params.maxTokens > 0)
      ? { ...params, maxTokens: reserve }
      : params;
  };
  return {
    async complete(params) {
      params.signal?.throwIfAborted();
      return abortable(llm.complete(bounded(params)), params.signal);
    },
    async completeFull(params) {
      params.signal?.throwIfAborted();
      return abortable(llm.completeFull(bounded(params)), params.signal);
    },
    async stream(params, emit) {
      params.signal?.throwIfAborted();
      return abortable(
        llm.stream(bounded(params), (text) => {
          params.signal?.throwIfAborted();
          emit(text);
        }),
        params.signal,
      );
    },
  };
}

/**
 * Переполнение окна контекста — отдельный случай, а не «провайдер отказал».
 *
 * Провайдеры сообщают об этом по-разному: `context_length_exceeded`,
 * «maximum context length is N tokens», «prompt is too long». Общее у них —
 * это ошибка настройки, а не сбоя, и лечится она бюджетом, а не повтором.
 * Сырой текст провайдера читателю ничего не говорит, поэтому он заменяется
 * фразой, по которой видно, что менять.
 */
const OVERFLOW_MARKERS = [
  'context_length_exceeded',
  'maximum context length',
  'context window',
  'prompt is too long',
  'too many tokens',
  'reduce the length',
  'string too long',
];

export function isContextOverflow(error: unknown): boolean {
  const message = (error instanceof Error ? error.message : String(error)).toLowerCase();

  return OVERFLOW_MARKERS.some((marker) => message.includes(marker));
}

/** Текст для читателя: что случилось и что с этим делать. */
export function describeFailure(error: unknown): string {
  if (isContextOverflow(error)) {
    const raw = error instanceof Error ? error.message : String(error);

    return [
      'Запрос не влез в окно контекста модели, и провайдер отверг его целиком.',
      'Уменьшите окно ответа: `RAG_CONTEXT_TOKENS` (размер окна модели в токенах)',
      'или `RAG_CONTEXT_CHARS` (бюджет в символах) — бюджет выводится из меньшего',
      'из двух. Если модель поддерживает больше, чем 32 000 токенов, поднимите',
      '`RAG_CONTEXT_TOKENS`: по умолчанию исходим из скромного окна.',
      `Ответ провайдера: ${raw.slice(0, 200)}`,
    ].join(' ');
  }

  return error instanceof Error ? error.message : 'Неизвестная ошибка';
}
