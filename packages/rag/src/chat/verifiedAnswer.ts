import type { SourceCheck } from '../research/freshness';
import type { ChatEvent, Emit } from './events';
import type { ChatMetrics } from './metrics';
import { Verification } from './sufficiency';

type Done = Extract<ChatEvent, { type: 'done' }>;
export type CheckedMaterial<T> = {
  sourceChecks?: SourceCheck[];
  recheck?: () => Promise<boolean>;
  refresh?: () => Promise<T>;
};

/** До запуска Критика показываем уже собранный текст, включая дочитывания и
 * раскрытые ссылки. Отменить этот снимок может только изменение исходников. */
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
    let streamed = '';
    let answer: Extract<ChatEvent, { type: 'answer-done' }> | undefined;
    let summary: Extract<ChatEvent, { type: 'answer-summary' }> | undefined;
    await write(snapshot, (event) => {
      if (event.type === 'done') done = event;
      else if (event.type === 'answer-done') answer = event;
      else if (event.type === 'answer-summary') summary = event;
      else {
        if (event.type === 'delta' && event.section === undefined) streamed += event.text;
        // Если пользователь уже видит точный текст, подтверждаем его только
        // после сверки файлов. Иначе публикуем результат дочитывания до проверки.
        if (
          answer &&
          answer.text !== streamed &&
          event.type === 'stage' &&
          event.verification &&
          event.stage === 'write'
        ) {
          emit(answer);
          answer = undefined;
        }
        emit(event);
      }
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
      if (answer) emit(answer);
      if (summary) emit(summary);
    }
    const checks = snapshot.sourceChecks ?? [];
    if (changed) {
      const current = new Verification();
      current.assessment = {
        status: 'unknown',
        reason: 'unstable_sources',
        gaps: checks
          .filter((s) => s.status === 'unavailable' || s.changedDuring)
          .map((s) => (s.galaxyName ? s.galaxyName + ':' : '') + s.path),
      };
      done.verification = current.report();
    }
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
