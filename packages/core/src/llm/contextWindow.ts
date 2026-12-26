import {
  contextReserveTokens,
  estimateContextMessagesTokens,
  resolveCallBudget,
  type CallBudgetDecision,
  type CallBudgetOptions,
  type TokenBudget,
} from '@cognidoc/contracts';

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
export const reserveFor: typeof contextReserveTokens = contextReserveTokens;

export type WindowRequest = {
  contextTokens: number;
  budget?: TokenBudget;
  system: string;
  user: string;
  messages?: readonly { content: string }[];
  label?: string;
  model?: string;
  maxTokens?: number;
};

/**
 * Проверяет, что запрос вместе с резервом помещается в окно.
 *
 * Ноль в `contextTokens` — окно не ограничено: прежнее поведение сохраняется,
 * пока предел не задан явно. Превышение — ошибка до вызова провайдера, а не
 * после: иначе причина приходит сырым текстом, и её ищут не там.
 */
export function assertFitsWindow(request: WindowRequest): CallBudgetDecision {
  const input = estimateContextMessagesTokens(
    request.messages ?? [{ content: request.system }, { content: request.user }],
  );
  const decision = resolveCallBudget(request, {
    model: request.model,
    maxTokens: request.maxTokens,
    inputTokens: input,
  });
  if (decision.feasible && input <= decision.inputTokens) return decision;

  throw new ContextWindowExceededError(explainOverflow(request, input, decision));
}

/**
 * Input allowance for proactive source reduction. With `adaptive: false`,
 * retain physical-window checks while leaving request-cap enforcement to the
 * final provider preflight.
 */
export function inputTokensForAdaptation(
  request: Pick<WindowRequest, 'contextTokens' | 'budget'>,
  options: CallBudgetOptions = {},
): number {
  return resolveCallBudget(request, { ...options, forMaterial: true }).inputTokens;
}

function explainOverflow(
  request: WindowRequest,
  input: number,
  decision: CallBudgetDecision,
): string {
  const where = request.label ? `${request.label}: ` : '';
  const model = request.model ? ` (${request.model})` : '';
  const window = decision.requestTokens;

  return (
    `${where}запрос не влезает в окно модели${model}: ~${input} токенов входа, ` +
    `входной предел ${decision.inputTokens}, ответ ${decision.maxTokens}, ` +
    `страховочный запас ${decision.safetyTokens}, предел запроса ${window}. Запрос не отправлен. ` +
    `Уменьшите COGNIDOC_MAX_FILE_CHARS или COGNIDOC_CHUNK_CHARS либо поднимите ` +
    `COGNIDOC_CONTEXT_TOKENS / COGNIDOC_MAX_TOKENS, если модель поддерживает больше.`
  );
}
