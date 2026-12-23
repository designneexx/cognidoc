import { describe, expect, it, vi } from 'vitest';
import { createResearchControl, controlledLlm } from '../chat/control';
import type { CompleteParams, Llm } from '../llm';
import { shareResearch } from '../research/shared';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe('управление исследованием', () => {
  it('отменяет только текущий вызов по его собственному сигналу', async () => {
    const control = createResearchControl();
    const caller = new AbortController();
    const complete = vi.fn((_params: CompleteParams) => new Promise<string>(() => {}));
    const task = controlledLlm({ complete } as unknown as Llm, control).complete({
      model: 'test',
      messages: [],
      signal: caller.signal,
    });
    await vi.waitFor(() => expect(complete).toHaveBeenCalledTimes(1));
    const reason = new Error('отмена отдельного вызова');
    caller.abort(reason);
    await expect(task).rejects.toBe(reason);
    expect(complete.mock.calls[0]?.[0].signal?.reason).toBe(reason);
    expect(control.signal.aborted).toBe(false);
  });

  it('пауза удерживает следующий вызов модели, продолжение запускает его', async () => {
    const control = createResearchControl();
    const complete = vi.fn<(params: CompleteParams) => Promise<string>>(async () => 'ready');
    control.pause();
    const task = controlledLlm({ complete } as unknown as Llm, control).complete({
      model: 'test',
      messages: [],
    });
    await Promise.resolve();
    expect(complete).not.toHaveBeenCalled();
    control.resume();
    await expect(task).resolves.toBe('ready');
    expect(complete.mock.calls[0]?.[0]).toMatchObject({ signal: control.signal });
  });

  it('остановка отменяет активный запрос и запрещает последующие вызовы', async () => {
    const control = createResearchControl();
    const complete = vi.fn(() => new Promise<string>(() => {}));
    const llm = controlledLlm({ complete } as unknown as Llm, control);
    const task = llm.complete({ model: 'test', messages: [] });
    await vi.waitFor(() => expect(complete).toHaveBeenCalledTimes(1));
    control.stop();
    await expect(task).rejects.toMatchObject({ name: 'AbortError' });
    await expect(llm.complete({ model: 'test', messages: [] })).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(complete).toHaveBeenCalledTimes(1);
    expect(control.state).toBe('cancelled');
  });

  it('пауза удерживает уже поступившие части потока до продолжения', async () => {
    const control = createResearchControl();
    let send!: (text: string) => void;
    const finished = deferred<{ text: string; stop: 'stop' }>();
    const stream = vi.fn((_params: CompleteParams, emit: (text: string) => void) => {
      send = emit;
      return finished.promise;
    });
    const output = vi.fn();
    const task = controlledLlm({ stream } as unknown as Llm, control).stream(
      { model: 'test', messages: [] },
      output,
    );
    await vi.waitFor(() => expect(stream).toHaveBeenCalledTimes(1));
    control.pause();
    send('buffered');
    finished.resolve({ text: 'buffered', stop: 'stop' });
    await Promise.resolve();
    expect(output).not.toHaveBeenCalled();
    control.resume();
    await task;
    expect(output).toHaveBeenCalledWith('buffered');
  });

  it('отмена одного читателя не отменяет общую работу, последнего — отменяет', async () => {
    const shared = shareResearch<string>();
    const first = createResearchControl();
    const second = createResearchControl();
    let signal!: AbortSignal;
    const work = vi.fn((given: AbortSignal) => {
      signal = given;
      return new Promise<string>(() => {});
    });
    const one = shared('file', first, work);
    const two = shared('file', second, work);
    await vi.waitFor(() => expect(work).toHaveBeenCalledTimes(1));
    first.stop();
    await expect(one).rejects.toMatchObject({ name: 'AbortError' });
    expect(signal.aborted).toBe(false);
    second.stop();
    await expect(two).rejects.toMatchObject({ name: 'AbortError' });
    expect(signal.aborted).toBe(true);
  });

  it('общая работа продолжает для активного читателя, не наследуя паузу первого', async () => {
    const shared = shareResearch<string>();
    const first = createResearchControl();
    const second = createResearchControl();
    const proceed = deferred<void>();
    let passes = 0;
    const work = vi.fn(async (_signal: AbortSignal, checkpoint: () => Promise<void>) => {
      await proceed.promise;
      await checkpoint();
      passes++;
      return 'ready';
    });
    const one = shared('file', first, work);
    await vi.waitFor(() => expect(work).toHaveBeenCalledTimes(1));
    first.pause();
    proceed.resolve();
    await Promise.resolve();
    expect(passes).toBe(0);
    const two = shared('file', second, work);
    await expect(two).resolves.toBe('ready');
    expect(passes).toBe(1);
    first.resume();
    await expect(one).resolves.toBe('ready');
    expect(work).toHaveBeenCalledTimes(1);
  });
});
