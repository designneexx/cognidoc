/**
 * SystemModel. Параллелизм и ничего больше.
 *
 * В исходном замысле Дирижёр отвечал сразу за три разные вещи: кто с кем
 * говорит параллельно, в каком порядке разрешать зависимости и когда
 * остановиться. Это три независимых решения с тремя разными причинами
 * изменений, поэтому они разнесены: здесь только параллелизм, порядок —
 * в graph/topology, останов — в convergence.
 */

import { isAbortError, throwIfAborted } from '../io/abort';

export type PoolResult<T> = { ok: true; value: T } | { ok: false; error: unknown };

/**
 * Выполняет задачи с ограничением одновременности.
 *
 * Упавшая задача не роняет остальные: результат возвращается размеченным.
 * Разбор проекта из двухсот файлов не должен обрываться из-за одного файла,
 * на котором модель поперхнулась.
 */
export async function runPool<In, Out>(
  items: In[],
  limit: number,
  worker: (item: In, index: number) => Promise<Out>,
  signal?: AbortSignal,
): Promise<PoolResult<Out>[]> {
  const results: PoolResult<Out>[] = new Array(items.length);
  const concurrency = Math.max(1, Math.min(limit, items.length));

  let cursor = 0;

  async function drain(): Promise<void> {
    for (;;) {
      const index = cursor++;
      if (index >= items.length) return;
      throwIfAborted(signal);

      try {
        results[index] = { ok: true, value: await worker(items[index]!, index) };
      } catch (error) {
        if (isAbortError(error) || signal?.aborted) {
          cursor = items.length;
          throwIfAborted(signal);
          throw error;
        }
        results[index] = { ok: false, error };
      }
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => drain()));

  return results;
}

/** Успешные значения; неудачи отбрасываются вызывающей стороной осознанно. */
export function successes<T>(results: PoolResult<T>[]): T[] {
  return results.flatMap((result) => (result.ok ? [result.value] : []));
}

export function failures<T>(results: PoolResult<T>[]): unknown[] {
  return results.flatMap((result) => (result.ok ? [] : [result.error]));
}
