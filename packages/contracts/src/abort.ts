/** Освобождай подписки в finally, включая успешное завершение запроса. */
export function combineAbortSignals(
  first: AbortSignal,
  second?: AbortSignal,
): { signal: AbortSignal; dispose(): void } {
  if (!second || first === second) return { signal: first, dispose() {} };
  if (typeof AbortSignal.any === 'function') {
    return { signal: AbortSignal.any([first, second]), dispose() {} };
  }

  // Node 19 не поддерживает AbortSignal.any. Важны и порядок, и причина отмены.
  const sources = [first, second];
  const cancelled = sources.find((source) => source.aborted);
  if (cancelled) return { signal: cancelled, dispose() {} };
  const controller = new AbortController();
  let disposed = false;
  function dispose() {
    if (disposed) return;
    disposed = true;
    for (const source of sources) source.removeEventListener('abort', abort);
  }
  function abort() {
    const cancelled = sources.find((source) => source.aborted);
    if (!cancelled) return;
    dispose();
    controller.abort(cancelled.reason);
  }
  for (const source of sources) source.addEventListener('abort', abort, { once: true });
  return { signal: controller.signal, dispose };
}
