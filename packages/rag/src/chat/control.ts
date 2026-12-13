import type { CompleteParams, Llm } from '../llm';

export type RunState = 'running' | 'paused' | 'cancelled' | 'completed' | 'failed';
export type RunControl = { readonly signal: AbortSignal; checkpoint(): Promise<void> };
export type ResearchControl = RunControl & {
  readonly state: RunState;
  pause(): void;
  resume(): void;
  stop(): void;
  finish(state: 'completed' | 'failed'): void;
};

/** Пауза удерживает следующий этап; остановка немедленно отменяет активный транспорт. */
export function createResearchControl(
  onState: (state: RunState) => void = () => {},
): ResearchControl {
  const controller = new AbortController();
  let state: RunState = 'running';
  const waiting = new Set<() => void>();
  const terminal = (): boolean => ['cancelled', 'completed', 'failed'].includes(state);
  const change = (next: RunState): void => {
    if (state === next || terminal()) return;
    state = next;
    if (state !== 'paused') {
      waiting.forEach((resume) => resume());
      waiting.clear();
    }
    onState(state);
  };
  return {
    get signal() {
      return controller.signal;
    },
    get state() {
      return state;
    },
    async checkpoint() {
      controller.signal.throwIfAborted();
      if (state === 'paused') await new Promise<void>((resume) => waiting.add(resume));
      controller.signal.throwIfAborted();
    },
    pause() {
      change('paused');
    },
    resume() {
      change('running');
    },
    stop() {
      if (terminal()) return;
      controller.abort(new DOMException('Исследование остановлено', 'AbortError'));
      change('cancelled');
    },
    finish(next) {
      change(next);
    },
  };
}

/** Завершает ожидание даже если пользовательский транспорт не поддерживает отмену. */
export async function abortable<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work;
  let abort: () => void = () => {};
  const cancelled = new Promise<never>((_resolve, reject) => {
    abort = () => reject(signal.reason ?? new DOMException('Остановлено', 'AbortError'));
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
  });
  try {
    return await Promise.race([cancelled, work]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

/** Один wrapper закрывает все вызовы поиска и письма, включая вложенные стадии. */
export function controlledLlm(llm: Llm, control: RunControl): Llm {
  const request = (params: CompleteParams): CompleteParams => ({
    ...params,
    signal: params.signal ? AbortSignal.any([params.signal, control.signal]) : control.signal,
  });
  return {
    async complete(params) {
      await control.checkpoint();
      const result = await abortable(llm.complete(request(params)), control.signal);
      await control.checkpoint();
      return result;
    },
    async completeFull(params) {
      await control.checkpoint();
      const result = await abortable(llm.completeFull(request(params)), control.signal);
      await control.checkpoint();
      return result;
    },
    async stream(params, emit) {
      await control.checkpoint();
      let delivery = Promise.resolve();
      const result = await abortable(
        llm.stream(request(params), (delta) => {
          control.signal.throwIfAborted();
          delivery = delivery.then(async () => {
            await control.checkpoint();
            emit(delta);
          });
          void delivery.catch(() => {});
        }),
        control.signal,
      );
      await abortable(delivery, control.signal);
      await control.checkpoint();
      return result;
    },
  };
}
