import { afterEach, describe, expect, it, vi } from 'vitest';
import { combineAbortSignals } from '../abort.js';

describe('отмена без AbortSignal.any', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('переносит первую причину и отписывается от обоих источников', () => {
    vi.stubGlobal('AbortSignal', {});
    const a = new AbortController();
    const b = new AbortController();
    const offA = vi.spyOn(a.signal, 'removeEventListener');
    const offB = vi.spyOn(b.signal, 'removeEventListener');
    const { signal } = combineAbortSignals(a.signal, b.signal);
    const reason = new Error('остановлено');
    b.abort(reason);
    a.abort();
    expect(signal.reason).toBe(reason);
    expect(offA).toHaveBeenCalledTimes(1);
    expect(offB).toHaveBeenCalledTimes(1);
  });

  it('отменяется сразу, если запрос уже остановлен', () => {
    const a = AbortSignal.abort('первая причина');
    const b = AbortSignal.abort('вторая причина');
    vi.stubGlobal('AbortSignal', {});
    expect(combineAbortSignals(a, b).signal.reason).toBe('первая причина');
  });

  it('снимает подписки после успешной операции', () => {
    vi.stubGlobal('AbortSignal', {});
    const a = new AbortController();
    const b = new AbortController();
    const { signal, dispose } = combineAbortSignals(a.signal, b.signal);
    dispose();
    a.abort();
    b.abort();
    expect(signal.aborted).toBe(false);
  });
});
