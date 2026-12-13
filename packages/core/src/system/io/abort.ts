/** Отмена — управляющий сигнал, а не частичный сбой автора. */
export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new DOMException('Операция отменена', 'AbortError');
}

export function isAbortError(error: unknown): boolean {
  return (
    error instanceof Error && (error.name === 'AbortError' || error.name === 'APIUserAbortError')
  );
}

export async function abortable<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal?.aborted) {
    // Пользовательский callback мог отменить сигнал синхронно и вернуть
    // отклонённый promise: он тоже должен получить обработчик отказа.
    void work.catch(() => undefined);
  }
  throwIfAborted(signal);
  if (!signal) return work;
  let listener: (() => void) | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        listener = () => reject(new DOMException('Операция отменена', 'AbortError'));
        signal.addEventListener('abort', listener, { once: true });
      }),
    ]);
  } finally {
    if (listener) signal.removeEventListener('abort', listener);
  }
}
