import type {
  ChatMessage as PortMessage,
  ChatProvider,
  ChatRequest,
  ChatStopReason,
  CustomLlmProvider,
  CustomLlmRequest,
  CustomLlmResponse,
} from '@cognidoc/contracts';
import { abortable } from './chat/control';
import type { RagConfig } from './config';
import { assertFitsWindow } from './context-window';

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

/** A plain-text completion must not hide an answer cut off by the output limit. */
export class IncompleteResponseError extends Error {
  readonly partialText: string;

  constructor(partialText: string) {
    super('Ответ модели оборван лимитом токенов вывода. Неполный текст не принят как завершённый.');
    this.name = 'IncompleteResponseError';
    this.partialText = partialText;
  }
}

export const INCOMPLETE_RESPONSE_WARNING =
  '⚠️ Ответ может быть неполным: модель остановилась на лимите токенов вывода.';

export function withIncompleteResponseWarning(text: string): string {
  if (text.includes(INCOMPLETE_RESPONSE_WARNING)) return text;
  return `${text.trimEnd()}${text.trimEnd() ? '\n\n' : ''}${INCOMPLETE_RESPONSE_WARNING}`;
}

function completeText(result: CompleteResult): string {
  if (result.stop === 'length') throw new IncompleteResponseError(result.text);
  return result.text;
}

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

/**
 * Адаптер пользовательского провайдера к внутреннему `Llm`.
 *
 * Разница только в форме: снаружи сообщения и потолок ответа, внутри — те же
 * сообщения и `stop`. Провайдер, не умеющий поток, не отказ: текст придёт
 * одним куском, и разговор останется работоспособным.
 */
function adapterOf(provider: ChatProvider): Llm {
  const requestOf = (params: CompleteParams): ChatRequest => {
    return {
      model: params.model,
      messages: params.messages.map((message): PortMessage => ({
        role: message.role,
        content: message.content,
      })),
      ...(params.json === undefined ? {} : { json: params.json }),
      ...(params.maxTokens && params.maxTokens > 0 ? { maxTokens: params.maxTokens } : {}),
      ...(params.signal ? { signal: params.signal } : {}),
    };
  };

  const stopOf = (stop: ChatStopReason | undefined): StopReason => stop ?? 'stop';

  return {
    async complete(params): Promise<string> {
      const response = await provider.complete(requestOf(params));
      return completeText({ text: response.text, stop: stopOf(response.stop) });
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
 * Оба адаптера получают проверенный запрос с лимитом из createLlm.
 */
function adapterOfCustom(provider: CustomLlmProvider): Llm {
  const requestOf = (params: CompleteParams): CustomLlmRequest => {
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
      return completeText(resultOf(await provider.complete(requestOf(params))));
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

function createRawLlm(custom?: ChatProvider, customLlm?: CustomLlmProvider): Llm {
  if (custom) return adapterOf(custom);
  if (customLlm) return adapterOfCustom(customLlm);
  throw new Error(
    'Модель Вики не подключена. Укажите rag.provider или rag.customLlm и rag.models в cognidoc.config.*.',
  );
}

/** Сигнал передаётся транспорту; отменённые ответы пользовательского клиента не публикуются. */
export function createLlm(
  config: RagConfig,
  custom?: ChatProvider,
  customLlm?: CustomLlmProvider,
): Llm {
  const llm = createRawLlm(custom, customLlm);
  const models = new Set([config.routerModel, config.answerModel, config.heavyModel]);
  const bounded = (params: CompleteParams): CompleteParams => {
    if (!params.model?.trim() || !models.has(params.model))
      throw new Error('Запрошенная модель не задана в rag.models файла cognidoc.config.*.');
    const decision = assertFitsWindow({
      contextTokens: config.contextTokens,
      budget: config.budget,
      messages: params.messages,
      maxTokens: params.maxTokens,
      model: params.model,
      label: params.model,
    });
    return decision.maxTokens > 0 ? { ...params, maxTokens: decision.maxTokens } : params;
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
