import { describe, expect, it, vi } from 'vitest';
import { AuthorRole, loadConfig } from '../config';
import { createProvider } from '../llm/provider';
import { Budget } from '../system/io/budget';
import { S } from '../system/io/json';
import { runPool } from '../system/orchestration/scheduler';

const request = { role: AuthorRole.Engineer, system: 's', user: 'u', shape: S.string() };

describe('отмена core', () => {
  it('отменённый запрос не вызывает даже выбранный порт', async () => {
    const controller = new AbortController();
    controller.abort();
    const complete = vi.fn();
    const provider = createProvider(loadConfig({}, { models: { fast: 'local' } }), new Budget(0), {
      complete,
    });
    await expect(
      provider.complete({ ...request, signal: controller.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(complete).not.toHaveBeenCalled();
  });

  it('передаёт signal в оба пользовательских порта и прекращает ожидание', async () => {
    for (const port of ['llm', 'custom'] as const) {
      const controller = new AbortController();
      const complete = vi.fn((input: { signal?: AbortSignal }) => {
        expect(input.signal).toBe(controller.signal);
        return new Promise<never>(() => {});
      });
      const provider = createProvider(
        loadConfig({}, { models: { fast: 'local' } }),
        new Budget(0),
        port === 'llm' ? { complete } : undefined,
        port === 'custom' ? { complete } : undefined,
      );
      const pending = provider.complete({ ...request, signal: controller.signal });
      controller.abort();
      await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
      expect(complete).toHaveBeenCalledTimes(1);
    }
  });

  it('не начинает оставшиеся задачи пула после отмены', async () => {
    const worker = vi.fn(async () => {
      throw new DOMException('stop', 'AbortError');
    });
    await expect(runPool([1, 2, 3], 1, worker)).rejects.toMatchObject({ name: 'AbortError' });
    expect(worker).toHaveBeenCalledTimes(1);
  });
});
