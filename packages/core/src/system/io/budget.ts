/**
 * SystemModel. Учёт токенов и жёсткий потолок на прогон.
 *
 * Потолок именно жёсткий: при исчерпании вызовы начинают бросать, а не «стараться
 * поменьше». Мягкий бюджет в системе с N вызовами на N файлов не бюджет.
 */

export class BudgetExceededError extends Error {
  constructor(limit: number, spent: number) {
    super(`Бюджет исчерпан: потрачено ${spent} из ${limit} токенов`);
    this.name = 'BudgetExceededError';
  }
}

export type UsageDelta = {
  promptTokens: number;
  completionTokens: number;
};

/** Наблюдатель одного прогона. Отправка не всегда заканчивается учтённым ответом. */
export interface UsageObserver {
  sent(role: string, label?: string, retry?: 'author' | 'transport'): void;
  received(role: string, usage: UsageDelta, estimatedTokens: number): void;
  cached(role: string, label?: string): void;
}

export class Budget {
  private prompt = 0;
  private completion = 0;
  private calls = 0;
  private cacheHits = 0;

  constructor(
    private readonly limit: number,
    readonly observer: UsageObserver | undefined = undefined,
  ) {}

  /** Бросает до вызова, если лимит уже выбран. Дешевле, чем узнать после. */
  assertAvailable(): void {
    if (this.limit > 0 && this.total >= this.limit) {
      throw new BudgetExceededError(this.limit, this.total);
    }
  }

  record(delta: UsageDelta): void {
    this.prompt += delta.promptTokens;
    this.completion += delta.completionTokens;
    this.calls += 1;
  }

  /** Та же оценка отсутствующего usage для всех адаптеров. */
  recordCompletion(
    request: { role: string; system: string; user: string },
    text: string,
    usage?: Partial<UsageDelta>,
  ): void {
    const promptTokens = usage?.promptTokens ?? estimateTokens(request.system + request.user);
    const completionTokens = usage?.completionTokens ?? estimateTokens(text);
    const delta = { promptTokens, completionTokens };
    this.record(delta);
    this.observer?.received(
      request.role,
      delta,
      (usage?.promptTokens == null ? promptTokens : 0) +
        (usage?.completionTokens == null ? completionTokens : 0),
    );
  }

  recordCacheHit(role?: string, label?: string): void {
    this.cacheHits += 1;
    if (role) this.observer?.cached(role, label);
  }

  get total(): number {
    return this.prompt + this.completion;
  }

  get remaining(): number {
    return this.limit > 0 ? Math.max(0, this.limit - this.total) : Infinity;
  }

  snapshot(): {
    calls: number;
    cacheHits: number;
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    limit: number;
  } {
    return {
      calls: this.calls,
      cacheHits: this.cacheHits,
      promptTokens: this.prompt,
      completionTokens: this.completion,
      totalTokens: this.total,
      limit: this.limit,
    };
  }
}

/**
 * Грубая оценка токенов для случая, когда провайдер не вернул usage.
 * Занижать нельзя — потолок должен срабатывать раньше, а не позже, поэтому 3 симв/токен.
 */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 3);
}
