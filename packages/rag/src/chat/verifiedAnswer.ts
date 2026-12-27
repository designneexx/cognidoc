import type { SourceCheck } from '../research/freshness';
import type { ChatEvent, Emit } from './events';
import type { ChatMetrics } from './metrics';

type Done = Extract<ChatEvent, { type: 'done' }>;
export type CheckedMaterial<T> = {
  sourceChecks?: SourceCheck[];
  recheck?: () => Promise<boolean>;
  refresh?: () => Promise<T>;
};

/** Поток остаётся видимым. Итог и сводку подтверждаем только после сверки снимков. */
export async function verifiedAnswer<T extends CheckedMaterial<T>>(
  initial: T,
  write: (snapshot: T, send: Emit) => Promise<void>,
  emit: Emit,
  metrics: ChatMetrics,
  signal: AbortSignal,
): Promise<void> {
  let snapshot = initial;
  let chars = 0;
  for (let pass = 0; pass < 2; pass++) {
    signal.throwIfAborted();
    let done: Done | undefined;
    const final: ChatEvent[] = [];
    await write(snapshot, (event) => {
      if (event.type === 'done') done = event;
      else if (event.type === 'answer-done' || event.type === 'answer-summary') final.push(event);
      else emit(event);
    });
    if (!done) return;
    chars += done.usage.chars;
    signal.throwIfAborted();
    const changed = await snapshot.recheck?.();
    signal.throwIfAborted();
    if (changed) {
      emit({ type: 'answer-reset' });
      if (pass === 0 && snapshot.refresh) {
        emit({
          type: 'stage',
          stage: 'write',
          note: 'Файлы изменились во время анализа. Перечитываю их и обновляю ответ.',
        });
        const updated = await snapshot.refresh();
        signal.throwIfAborted();
        snapshot = updated;
        if (
          !updated.sourceChecks?.length ||
          updated.sourceChecks.some((s) => s.status !== 'unavailable')
        )
          continue;
      }
      // Не оставляем ни неподтверждённый ответ, ни его сводку в истории.
      emit({
        type: 'answer-done',
        text: 'Во время повторной проверки исходники изменились или стали недоступны. Не удалось подтвердить выводы. Повторите вопрос после завершения изменений.',
      });
    } else {
      for (const event of final) emit(event);
    }
    const checks = snapshot.sourceChecks ?? [];
    emit({
      ...done,
      ...(changed ? { partial: true, sources: [] } : {}),
      usage: {
        ...done.usage,
        chars,
        calls: metrics.calls() || done.usage.calls,
        elapsedMs: metrics.elapsedMs(),
        tokenCeiling: metrics.tokenCeiling(),
        ...(metrics.estimated() && { estimated: true }),
        sourceChecks: checks,
        ...(changed && { unstable: true }),
      },
    });
    return;
  }
}
