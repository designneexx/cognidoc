import { abortable, type RunControl } from '../chat/control';

type Flight<T> = {
  controller: AbortController;
  promise: Promise<T>;
  controls: Map<symbol, RunControl>;
  changed: Set<() => void>;
};

async function checkpoint<T>(flight: Flight<T>): Promise<void> {
  while (true) {
    flight.controller.signal.throwIfAborted();
    let changed!: () => void;
    const update = new Promise<'changed'>((resolve) => {
      changed = () => resolve('changed');
      flight.changed.add(changed);
    });
    try {
      const live = [...flight.controls.values()].filter((control) => !control.signal.aborted);
      const permitted = Promise.any(
        live.map(async (control) => {
          await abortable(control.checkpoint(), control.signal);
          return 'ready' as const;
        }),
      ).catch(() => update);
      const outcome = await abortable(Promise.race([permitted, update]), flight.controller.signal);
      if (outcome === 'ready') return;
    } finally {
      flight.changed.delete(changed);
    }
  }
}

/** Общая работа идёт, пока хотя бы один её читатель активен; отмена последнего прерывает её. */
export function shareResearch<T>(): (
  key: string,
  control: RunControl,
  work: (signal: AbortSignal, checkpoint: () => Promise<void>) => Promise<T>,
) => Promise<T> {
  const flights = new Map<string, Flight<T>>();
  return async (key, control, work) => {
    control.signal.throwIfAborted();
    let flight = flights.get(key);
    if (!flight || flight.controller.signal.aborted) {
      const created: Flight<T> = {
        controller: new AbortController(),
        controls: new Map(),
        changed: new Set(),
        promise: Promise.resolve().then(async () => {
          await checkpoint(created);
          return work(created.controller.signal, () => checkpoint(created));
        }),
      };
      flight = created;
      flights.set(key, created);
      void created.promise
        .finally(() => {
          if (flights.get(key) === created) flights.delete(key);
        })
        .catch(() => {});
    }
    const joined = flight;
    const subscription = Symbol();
    joined.controls.set(subscription, control);
    joined.changed.forEach((notify) => notify());
    try {
      const result = await abortable(joined.promise, control.signal);
      await control.checkpoint();
      return result;
    } finally {
      joined.controls.delete(subscription);
      joined.changed.forEach((notify) => notify());
      if (!joined.controls.size) {
        joined.controller.abort(new DOMException('Исследование остановлено', 'AbortError'));
      }
    }
  };
}
