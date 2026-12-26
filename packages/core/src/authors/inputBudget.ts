import { estimateContextMessagesTokens, type TokenBudget } from '@cognidoc/contracts';
import { ContextWindowExceededError, inputTokensForAdaptation } from '../llm/contextWindow';

const OMITTED = '\n[… часть материала не показана из-за окна контекста …]\n';
const NOTICE =
  'МАТЕРИАЛ СОКРАЩЁН ДО ОКНА МОДЕЛИ. Не считай пропуски отсутствием кода или связей; обозначь ограничения выводов.\n\n';

/** Бюджет применяется к данным перед построением промпта, не к сериализованному JSON. */
export function fitAuthorInput<In>(
  input: In,
  build: (input: In) => string,
  system: string,
  contextTokens: number,
  protectedFields: string[] = [],
  budget?: TokenBudget,
  model?: string,
  maxTokens?: number,
): { user: string; limited: boolean } {
  const original = build(input);
  const config = { contextTokens, budget };
  const available = inputTokensForAdaptation(config, { model, maxTokens });
  if (!Number.isFinite(available)) return { user: original, limited: false };
  // На малом окне оставляем для диагностики не больше четверти входа.
  const inputTokens = inputTokensForAdaptation(config, {
    model,
    maxTokens,
    inputReserveTokens: Math.min(1024, Math.floor(available / 4)),
  });
  const fits = (user: string) =>
    estimateContextMessagesTokens([{ content: system }, { content: user }]) <= inputTokens;
  if (fits(original)) return { user: original, limited: false };
  for (let size = 16_384; size >= 128; size = Math.floor(size / 2)) {
    const reduced = reduceInput(input, size, protectedFields) as In;
    const user = NOTICE + build(reduced);
    if (fits(user)) return { user, limited: true };
  }
  throw new ContextWindowExceededError(
    'Системные инструкции и обязательные поля не помещаются в окно модели',
  );
}

function reduceInput(value: unknown, size: number, protectedFields: string[]): unknown {
  if (typeof value === 'string') {
    if (value.length <= size) return value;
    const half = Math.floor((size - OMITTED.length) / 2);
    return value.slice(0, half) + OMITTED + value.slice(-half);
  }
  if (Array.isArray(value))
    return value
      .slice(0, Math.max(1, Math.floor(size / 128)))
      .map((item) => reduceInput(item, size, protectedFields));
  if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype)
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        protectedFields.includes(key) ? item : reduceInput(item, size, protectedFields),
      ]),
    );
  return value;
}
