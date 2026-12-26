import { contextReserveTokens } from '@cognidoc/contracts';
import { resolveContextBudget, type RagConfig } from '../config';

/**
 * При подборе материала оставляем место для входа даже при потолке ответа
 * больше всего окна. Точный предел ответа пересчитывается по готовому запросу.
 */
export function planningReserve(
  config: RagConfig,
  model: string,
  maxTokens?: number,
): number | undefined {
  const limits = resolveContextBudget(config, { model, maxTokens });
  if (!limits.adaptive) return undefined;
  if (!limits.requestTokens) return limits.maxTokens || undefined;
  return Math.min(contextReserveTokens(limits.requestTokens), limits.maxTokens);
}
