import { AsyncLocalStorage } from 'node:async_hooks';
import { performance } from 'node:perf_hooks';
import {
  estimateContextMessagesTokens,
  estimateContextTokens,
  resolveCallBudget,
  type CoreSettings,
} from '@cognidoc/contracts';
import { loadConfig } from '@cognidoc/core';

export type ChatMetrics = {
  elapsedMs(): number;
  tokenCeiling(): number;
  calls(): number;
  /** Хотя бы один вызов не имел заданной верхней границы ответа. */
  estimated(): boolean;
};

type Counters = { tokens: number; calls: number; estimated: boolean };
const scope = new AsyncLocalStorage<Counters>();

/** Один запуск чата, включая параллельные этапы и повторы. Провайдеры могут быть общими. */
export async function withChatMetrics<T>(work: (metrics: ChatMetrics) => Promise<T>): Promise<T> {
  const started = performance.now();
  const counters: Counters = { tokens: 0, calls: 0, estimated: false };
  return scope.run(counters, () =>
    work({
      elapsedMs: () => Math.round(performance.now() - started),
      tokenCeiling: () => counters.tokens,
      calls: () => counters.calls,
      estimated: () => counters.estimated,
    }),
  );
}

type CallLimits = {
  promptTokens: number;
  maxTokens: number;
  safetyTokens: number;
  requestTokens: number;
};

/**
 * Считаем только допущенные к отправке вызовы. Учитываем вход с запасом окна
 * и весь разрешённый выход, даже если провайдер оборвал ответ или вернул ошибку.
 * Без окна оставляем 10% на погрешность оценки входа. Если ещё и выход ничем
 * не ограничен, можем лишь оценить полученный текст с таким же запасом.
 */
export async function measureChatCall<T extends { text: string }>(
  limits: CallLimits,
  send: (observe?: (delta: string) => void) => Promise<T>,
): Promise<T> {
  const counters = scope.getStore();
  if (!counters) return send();
  const { promptTokens, requestTokens, safetyTokens, maxTokens } = limits;
  counters.calls++;
  counters.tokens += promptTokens + (requestTokens ? safetyTokens : Math.ceil(promptTokens / 10));
  if (maxTokens > 0) {
    counters.tokens += maxTokens;
    return send();
  }
  counters.estimated = true;
  let received = '';
  try {
    const result = await send((delta) => {
      received += delta;
    });
    received = result.text;
    return result;
  } finally {
    const output = estimateContextTokens(received);
    counters.tokens += output + Math.ceil(output / 10);
  }
}

/** Адресный анализ файла вызывает авторов Core в обход RAG-адаптера. */
export function withCoreChatMetrics(settings: CoreSettings): CoreSettings {
  const { llm, customLlm } = settings;
  function measure<T extends { text: string }>(
    messages: { content: string }[],
    tier: 'fast' | 'heavy',
    maxTokens: number | undefined,
    send: () => Promise<T>,
  ): Promise<T> {
    if (!scope.getStore()) return send();
    const config = loadConfig({}, settings);
    const promptTokens = estimateContextMessagesTokens(messages);
    const limits = resolveCallBudget(config, {
      model: config.models[tier],
      inputTokens: promptTokens,
      maxTokens,
    });
    return measureChatCall({ ...limits, promptTokens }, send);
  }
  if (llm)
    return {
      ...settings,
      llm: {
        nodeResearchKey: llm.nodeResearchKey,
        complete: (request) =>
          measure(
            [{ content: request.system }, { content: request.user }],
            request.tier,
            request.maxTokens,
            () => llm.complete(request),
          ),
      },
    };
  if (customLlm)
    return {
      ...settings,
      customLlm: {
        nodeResearchKey: customLlm.nodeResearchKey,
        complete: (request) =>
          measure(
            request.messages,
            request.tier === 'heavy' ? 'heavy' : 'fast',
            request.maxTokens,
            () => customLlm.complete(request),
          ),
      },
    };
  return settings;
}
