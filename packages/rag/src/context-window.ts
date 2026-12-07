import { CHARS_PER_TOKEN } from './retrieve/budget';

/**
 * Бюджет одного запроса к модели.
 *
 * Окно — физический предел: запрос больше окна провайдер отвергает целиком.
 * Поэтому весь вход (системная установка, история, материал) вместе с резервом
 * на ответ обязан укладываться в окно ещё до отправки.
 *
 * Оценка консервативная, 3.2 символа на токен: промах внутрь только сокращает
 * материал, промах наружу ломает ответ целиком.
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

export type WindowMessage = { content: string };

export function estimateMessagesTokens(messages: WindowMessage[]): number {
  const chars = messages.reduce((total, message) => total + message.content.length, 0);

  return Math.ceil(chars / CHARS_PER_TOKEN);
}

/** Окно не задано — ограничения нет: прежнее поведение сохраняется. */
export function assertFitsWindow(params: {
  contextTokens: number;
  messages: WindowMessage[];
  maxTokens?: number;
  label?: string;
}): void {
  const { contextTokens } = params;
  if (!Number.isFinite(contextTokens) || contextTokens <= 0) return;

  const input = estimateMessagesTokens(params.messages);
  const reserve =
    params.maxTokens && params.maxTokens > 0 ? params.maxTokens : reserveFor(contextTokens);

  if (input + reserve <= contextTokens) return;

  throw new ContextWindowExceededError(explainOverflow(params, input, reserve));
}

function explainOverflow(
  params: { contextTokens: number; label?: string; maxTokens?: number },
  input: number,
  reserve: number,
): string {
  const where = params.label ? `${params.label}: ` : '';

  return (
    `${where}запрос не влезает в окно модели: ~${input} токенов входа, ` +
    `резерв на ответ ${reserve}, окно ${params.contextTokens}. Запрос не отправлен. ` +
    `Уменьшите RAG_CONTEXT_CHARS или RAG_PLAN_CHUNK_CHARS либо поднимите ` +
    `RAG_CONTEXT_TOKENS, если модель поддерживает больше.`
  );
}
