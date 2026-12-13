import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthorRole, loadConfig } from '../config';
import { createProvider } from '../llm/provider';
import { Budget } from '../system/io/budget';
import { S } from '../system/io/json';
import { runPool } from '../system/orchestration/scheduler';

const mock = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock('openai', () => ({
  default: class {
    chat = { completions: { create: mock.create } };
  },
}));
vi.mock('../system/io/logger', () => ({ warn: vi.fn(), step: vi.fn() }));

const request = { role: AuthorRole.Engineer, system: 's', user: 'u', shape: S.string() };
beforeEach(() => {
  mock.create.mockReset();
});

describe('отмена core', () => {
  it('передаёт signal в SDK и не повторяет отменённый сетевой запрос', async () => {
    const controller = new AbortController();
    const provider = createProvider(
      { ...loadConfig(), apiKey: 'test', maxRetries: 3 },
      new Budget(0),
    );
    mock.create.mockImplementation((_body, options: { signal: AbortSignal }) => {
      expect(options.signal).toBe(controller.signal);
      return new Promise((_resolve, reject) =>
        options.signal.addEventListener(
          'abort',
          () => reject(new DOMException('stop', 'AbortError')),
          { once: true },
        ),
      );
    });
    const pending = provider.complete({ ...request, signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(mock.create).toHaveBeenCalledTimes(1);
  });

  it('передаёт signal в оба пользовательских порта и прекращает ожидание', async () => {
    for (const port of ['llm', 'custom'] as const) {
      const controller = new AbortController();
      const complete = vi.fn((input: { signal?: AbortSignal }) => {
        expect(input.signal).toBe(controller.signal);
        return new Promise<never>(() => {});
      });
      const provider = createProvider(
        loadConfig(),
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
