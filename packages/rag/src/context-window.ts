import {
  contextReserveTokens,
  estimateContextMessagesTokens,
  resolveCallBudget,
} from '@cognidoc/contracts';
import type { RagConfig } from './config';

/**
 * Бюджет одного запроса к модели.
 *
 * Окно — физический предел: запрос больше окна провайдер отвергает целиком.
 * Поэтому весь вход (системная установка, история, материал) вместе с резервом
 * на ответ обязан укладываться в окно ещё до отправки.
 *
 * Используем максимум счётчиков cl100k/o200k и отдельный запас для отличий
 * токенизатора провайдера; число символов само по себе не гарантирует попадание.
 */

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
  return contextReserveTokens(contextTokens);
}

export type WindowMessage = { content: string };

export function estimateMessagesTokens(messages: WindowMessage[]): number {
  return estimateContextMessagesTokens(messages);
}

/** Окно не задано — ограничения нет: прежнее поведение сохраняется. */
export function assertFitsWindow(params: {
  contextTokens: number;
  budget?: RagConfig['budget'];
  messages: WindowMessage[];
  maxTokens?: number;
  model?: string;
  label?: string;
}) {
  const input = estimateMessagesTokens(params.messages);
  const decision = resolveCallBudget(
    { contextTokens: params.contextTokens, budget: params.budget },
    { model: params.model, maxTokens: params.maxTokens, inputTokens: input },
  );
  if (decision.feasible && input <= decision.inputTokens)
    return { ...decision, promptTokens: input };

  throw new ContextWindowExceededError(explainOverflow(params, input, decision));
}

function explainOverflow(
  params: { contextTokens: number; label?: string },
  input: number,
  decision: ReturnType<typeof resolveCallBudget>,
): string {
  const where = params.label ? `${params.label}: ` : '';

  return (
    `${where}запрос не влезает в окно модели: ~${input} токенов входа, ` +
    `резерв на ответ ${decision.maxTokens}, дополнительный запас ${decision.safetyTokens} токенов, ` +
    `предел запроса ${decision.requestTokens}. Бюджет не оставляет минимального места для ответа. Запрос не отправлен. ` +
    `Уменьшите RAG_CONTEXT_CHARS или RAG_PLAN_CHUNK_CHARS либо поднимите ` +
    `RAG_CONTEXT_TOKENS / COGNIDOC_MAX_TOKENS, если модель поддерживает больше.`
  );
}
