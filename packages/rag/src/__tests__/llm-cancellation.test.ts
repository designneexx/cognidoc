import type { ChatRequest } from '@cognidoc/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadRagConfig } from '../config';
import { createLlm } from '../llm';

afterEach(() => vi.unstubAllGlobals());

describe('отмена транспорта Вики', () => {
  it.each(['complete', 'stream'] as const)(
    'Провайдер %s отменяет HTTP и не повторяет отменённый запрос',
    async (method) => {
      let transportSignal: AbortSignal | undefined;
      const transport = vi.fn(
        (_input: unknown, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            transportSignal = init?.signal ?? undefined;
            transportSignal?.addEventListener('abort', () => reject(transportSignal?.reason), {
              once: true,
            });
          }),
      );
      vi.stubGlobal('fetch', transport);
      const controller = new AbortController();
      const complete = async (request: ChatRequest) => {
        const response = await fetch('http://provider.invalid/', { signal: request.signal });
        return { text: await response.text() };
      };
      const llm = createLlm(loadRagConfig({ models: { answer: 'test' } }), {
        complete,
        stream: complete,
      });
      const params = { model: 'test', messages: [], signal: controller.signal };
      const result = method === 'stream' ? llm.stream(params, () => {}) : llm.complete(params);
      await vi.waitFor(() => expect(transport).toHaveBeenCalledTimes(1));
      controller.abort();
      await expect(result).rejects.toBeDefined();
      expect(transportSignal?.aborted).toBe(true);
      expect(transport).toHaveBeenCalledTimes(1);
    },
  );
  it('передаёт сигнал порту и прекращает ожидание провайдера, игнорирующего отмену', async () => {
    const controller = new AbortController();
    const complete = vi.fn<(request: ChatRequest) => Promise<{ text: string }>>(
      () => new Promise(() => {}),
    );
    const llm = createLlm(loadRagConfig({ models: { answer: 'test' } }), { complete });
    const result = llm.complete({ model: 'test', messages: [], signal: controller.signal });
    expect(complete.mock.calls[0]?.[0].signal).toBe(controller.signal);
    controller.abort();
    await expect(result).rejects.toMatchObject({ name: 'AbortError' });
    await expect(
      llm.complete({ model: 'test', messages: [], signal: controller.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(complete).toHaveBeenCalledTimes(1);
  });

  it('передаёт сигнал единому CustomLlmProvider', async () => {
    const controller = new AbortController();
    const complete = vi.fn(async () => ({ text: 'answer' }));
    const llm = createLlm(loadRagConfig({ models: { answer: 'test' } }), undefined, { complete });
    await expect(
      llm.complete({ model: 'test', messages: [], signal: controller.signal }),
    ).resolves.toBe('answer');
    expect(complete).toHaveBeenCalledWith(
      expect.objectContaining({ module: 'rag', signal: controller.signal }),
    );
  });
});
