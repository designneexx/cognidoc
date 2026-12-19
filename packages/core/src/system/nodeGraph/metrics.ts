import type { UsageDelta, UsageObserver } from '../io/budget';

function counters() {
  return {
    requests: 0,
    calls: 0,
    cacheHits: 0,
    authorRetries: 0,
    transportRetries: 0,
    retries: 0,
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    estimatedTokens: 0,
    reportedTokens: 0,
  };
}

type Counts = ReturnType<typeof counters>;
type Stage = Counts & { elapsedMs: number };
type Usage = Stage & {
  llmNodes: number;
  cachedNodes: number;
  stages: Record<string, Stage>;
  roles: Record<string, Counts>;
};

/**
 * Дирижёр меняет фазу только после завершения её пула. Засекаем прошедшее время,
 * не суммируя длительности параллельных вызовов. Каждый ответ учитывается в момент
 * записи в Budget, поэтому одновременные обращения авторов не смешивают токены.
 */
export class NodeMetrics implements UsageObserver {
  private readonly started = performance.now();
  private entered = this.started;
  private current: Stage = { ...counters(), elapsedMs: 0 };
  private readonly stages = new Map([['inventory', this.current]]);
  private readonly roles = new Map<string, Counts>();
  private readonly totals = counters();
  private readonly sentNodes = new Set<string>();
  private readonly cachedNodes = new Set<string>();

  stage(name: string): void {
    const now = performance.now();
    this.current.elapsedMs += now - this.entered;
    this.entered = now;
    this.current = this.stages.get(name) ?? { ...counters(), elapsedMs: 0 };
    this.stages.set(name, this.current);
  }

  private targets(role: string) {
    const row = this.roles.get(role) ?? counters();
    this.roles.set(role, row);
    return [this.totals, this.current, row];
  }

  sent(role: string, label?: string, retry?: 'author' | 'transport'): void {
    // Метка Инженера включает адрес и id узла. Повтор после ошибки не добавляет узел.
    if (role === 'engineer' && label) this.sentNodes.add(label);
    for (const row of this.targets(role)) {
      row.requests++;
      if (retry) row.retries++;
      if (retry === 'author') row.authorRetries++;
      if (retry === 'transport') row.transportRetries++;
    }
  }

  received(role: string, usage: UsageDelta, estimatedTokens: number): void {
    const total = usage.promptTokens + usage.completionTokens;
    for (const row of this.targets(role)) {
      row.calls++;
      row.promptTokens += usage.promptTokens;
      row.completionTokens += usage.completionTokens;
      row.totalTokens += total;
      row.estimatedTokens += estimatedTokens;
      row.reportedTokens += total - estimatedTokens;
    }
  }

  cached(role: string, label?: string): void {
    if (role === 'engineer' && label) this.cachedNodes.add(label);
    for (const row of this.targets(role)) row.cacheHits++;
  }

  snapshot(): Usage {
    const now = performance.now();
    const stages = Object.fromEntries(
      [...this.stages].map(([name, row]) => [
        name,
        {
          ...row,
          elapsedMs: Math.round(row.elapsedMs + (row === this.current ? now - this.entered : 0)),
        },
      ]),
    );
    return {
      ...this.totals,
      llmNodes: this.sentNodes.size,
      cachedNodes: this.cachedNodes.size,
      elapsedMs: Math.round(now - this.started),
      stages,
      roles: Object.fromEntries([...this.roles].map(([name, row]) => [name, { ...row }])),
    };
  }
}
