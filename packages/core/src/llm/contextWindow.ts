import { contextInputTokens, estimateContextMessagesTokens } from '@cognidoc/contracts';

/**
 * Бюджет одного запроса к модели.
 *
 * Окно — физический предел, а не пожелание: запрос больше окна провайдер
 * отвергает целиком, и ответа не будет вовсе. Поэтому до отправки считается
 * весь вход (system + user) и резервируется место под ответ.
 *
 * Общий счётчик использует токенизаторы cl100k/o200k и запас для других
 * семейств моделей; статистическая оценка расхода прогона от этого отделена.
 */

const MIN_RESERVE_TOKENS = 2_000;

export class ContextWindowExceededError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ContextWindowExceededError';
  }
}

/**
 * Сколько токенов оставить ответу.
 *
 * Четверть окна, но не меньше 2 000 и никогда больше половины: при окне
 * в тысячу токенов резерв в две тысячи оставил бы входу отрицательное место,
 * и запрос ушёл бы заведомо сверх лимита.
 */
export function reserveFor(contextTokens: number): number {
  if (!Number.isFinite(contextTokens) || contextTokens <= 0) return 0;

  const wanted = Math.max(MIN_RESERVE_TOKENS, Math.floor(contextTokens * 0.25));
  const ceiling = Math.max(1, Math.floor(contextTokens / 2));

  return Math.min(wanted, ceiling);
}

export type WindowRequest = {
  contextTokens: number;
  system: string;
  user: string;
  label?: string;
  model?: string;
};

/**
 * Проверяет, что запрос вместе с резервом помещается в окно.
 *
 * Ноль в `contextTokens` — окно не ограничено: прежнее поведение сохраняется,
 * пока предел не задан явно. Превышение — ошибка до вызова провайдера, а не
 * после: иначе причина приходит сырым текстом, и её ищут не там.
 */
export function assertFitsWindow(request: WindowRequest): void {
  const { contextTokens } = request;
  if (!Number.isFinite(contextTokens) || contextTokens <= 0) return;

  const input = estimateContextMessagesTokens([
    { content: request.system },
    { content: request.user },
  ]);
  const reserve = reserveFor(contextTokens);

  if (input <= contextInputTokens(contextTokens)) return;

  throw new ContextWindowExceededError(explainOverflow(request, input, reserve));
}

function explainOverflow(request: WindowRequest, input: number, reserve: number): string {
  const where = request.label ? `${request.label}: ` : '';
  const model = request.model ? ` (${request.model})` : '';

  return (
    `${where}запрос не влезает в окно модели${model}: ~${input} токенов входа, ` +
    `резерв на ответ ${reserve}, запас токенизации ${Math.ceil(request.contextTokens * 0.1)}, окно ${request.contextTokens}. Запрос не отправлен. ` +
    `Уменьшите COGNIDOC_MAX_FILE_CHARS или COGNIDOC_CHUNK_CHARS либо поднимите ` +
    `COGNIDOC_CONTEXT_TOKENS, если модель поддерживает больше.`
  );
}
