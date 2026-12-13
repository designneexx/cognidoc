/** Шаблоны вывода точки входа и системного прогресса. */
export const logMessages = {
  phaseEnd: (title: string, elapsed: string): string => `   └ ${title}: ${elapsed}s`,
  phaseStart: (
    stamp: string,
    index: number,
    title: string,
    units: number,
    overall: string,
  ): string =>
    `\n[${stamp}] ── Фаза ${index}. ${title}${units > 0 ? `, работ: ${units}` : ''}${overall}`,
  overall: (percent: number): string => ` · ${percent}% всего`,
  itemStarted: (name: string): string => `   → ${name}`,
  itemDone: (counter: string, name: string, seconds: string, note?: string): string =>
    `   ✓ ${counter} ${name} (${seconds}s)${note ? ` — ${note}` : ''}`,
  itemFailed: (name: string, reason: string): string => `   ✗ ${name} — ${reason}`,
  counter: (done: number, total: number, overall?: number): string => {
    const overallText = overall === undefined ? '' : ` · ${overall}% всего`;
    return total > 0
      ? `[${done}/${total} · ${Math.round((done / total) * 100)}% фаза${overallText}]`
      : `[${done}${overallText}]`;
  },
  info: (message: string): string => `   ${message}`,
  step: (message: string): string => `   · ${message}`,
  warn: (message: string): string => `   ! ${message}`,
  debug: (label: string, payload: unknown): string =>
    `   · ${label}: ${JSON.stringify(payload).slice(0, 400)}`,
  project: (rootDir: string): string => `\nПроект: ${rootDir}`,
  dryRun: 'Режим: сухой прогон, обращений к модели не будет',
  models: (fast: string, heavy: string): string => `Модели: ${fast} (разбор) / ${heavy} (синтез)`,
  budget: (tokens: number): string => `Бюджет: ${tokens} токенов`,
  completed: (input: {
    elapsed: string;
    representationDir: string;
    documentPath: string;
    artifactsPath: string;
    calls: number;
    cacheHits: number;
    totalTokens: number;
    promptTokens: number;
    completionTokens: number;
  }): string =>
    [
      '',
      `Готово за ${input.elapsed}s`,
      `Представление: ${input.representationDir}`,
      `Документация:  ${input.documentPath}`,
      `Артефакты:     ${input.artifactsPath}`,
      `Вызовов:       ${input.calls}, из кэша ${input.cacheHits}`,
      `Токенов:       ${input.totalTokens} (промпт ${input.promptTokens}, ответ ${input.completionTokens})`,
    ].join('\n'),
  budgetAdvice: 'Поднимите --budget или запустите повторно: уже посчитанное возьмётся из кэша.',
};
