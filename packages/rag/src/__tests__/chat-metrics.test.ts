import { estimateContextMessagesTokens, estimateContextTokens } from '@cognidoc/contracts';
import { describe, expect, it, vi } from 'vitest';
import { withChatMetrics, withCoreChatMetrics } from '../chat/metrics';
import { loadRagConfig } from '../config';
import { createLlm } from '../llm';

const request = {
  model: 'tiny',
  messages: [{ role: 'user' as const, content: 'Что изменилось?' }],
};
const input = estimateContextMessagesTokens(request.messages);
const config = loadRagConfig({
  contextTokens: 32_768,
  models: { answer: 'tiny' },
  budget: { requestTokens: 8_000, maxOutputTokens: 500, safetyMargin: 0.05 },
});

describe('метрики одного запуска Вики', () => {
  it('складывает вход, запас и разрешённый выход всех попыток, в том числе неуспешных', async () => {
    const complete = vi
      .fn()
      .mockRejectedValueOnce(new Error('сбой'))
      .mockResolvedValue({ text: 'ок' });
    const llm = createLlm(config, {
      complete,
      async stream(_, emit) {
        emit('раз');
        emit('два');
        return { text: 'раздва' };
      },
    });
    const result = await withChatMetrics(async (metrics) => {
      await expect(llm.complete(request)).rejects.toThrow('сбой');
      await llm.completeFull({ ...request, maxTokens: 25 });
      await llm.stream({ ...request, maxTokens: 1_024 }, () => {});
      expect(metrics.calls()).toBe(3);
      expect(metrics.tokenCeiling()).toBe(3 * (input + 400) + 500 + 25 + 500);
      expect(metrics.estimated()).toBe(false);
      expect(metrics.elapsedMs()).toBeGreaterThanOrEqual(0);
      return 'готово';
    });
    expect(result).toBe('готово');
  });

  it('не учитывает неотправленные запросы и ограничивает ответ остатком окна', async () => {
    const complete = vi.fn(async () => ({ text: 'ок' }));
    const llm = createLlm(
      { ...config, budget: { requestTokens: input + 8, safetyMargin: 0 } },
      { complete },
    );
    await withChatMetrics(async (metrics) => {
      await expect(llm.complete({ ...request, signal: AbortSignal.abort() })).rejects.toThrow();
      await expect(llm.complete({ ...request, model: 'unknown' })).rejects.toThrow('rag.models');
      await expect(
        llm.complete({ ...request, messages: Array(10).fill(request.messages[0]) }),
      ).rejects.toThrow('не влезает');
      expect(metrics.calls()).toBe(0);
      expect(metrics.tokenCeiling()).toBe(0);
      await llm.complete({ ...request, maxTokens: 500 });
      expect(metrics.tokenCeiling()).toBe(input + 8);
      expect(metrics.calls()).toBe(1);
      expect(complete).toHaveBeenCalledOnce();
    });
  });

  it('разделяет одновременные чаты, вложенные области и вызовы без области на одном транспорте', async () => {
    const llm = createLlm(config, undefined, { complete: async () => ({ text: 'ок' }) });
    const chat = (count: number) =>
      withChatMetrics(async (metrics) => {
        await Promise.all(Array.from({ length: count }, () => llm.stream(request, () => {})));
        await withChatMetrics(async (other) => {
          await llm.complete(request);
          expect(other.calls()).toBe(1);
        });
        await llm.completeFull(request);
        return [metrics.calls(), metrics.tokenCeiling()];
      });
    const [a, b] = await Promise.all([chat(1), chat(3), llm.complete(request)]);
    expect(a).toEqual([2, 2 * (input + 900)]);
    expect(b).toEqual([4, 4 * (input + 900)]);
  });

  it('помечает выход без лимита и учитывает сохранившийся текст оборванного потока', async () => {
    const text = 'часть';
    const output = estimateContextTokens(text);
    const llm = createLlm(
      { ...config, contextTokens: 0, budget: undefined },
      {
        async complete() {
          return { text, stop: 'length' };
        },
        async stream(_, emit) {
          emit(text);
          throw new Error('обрыв');
        },
      },
    );
    await withChatMetrics(async (metrics) => {
      await expect(llm.complete(request)).rejects.toThrow('лимитом');
      await expect(llm.stream(request, () => {})).rejects.toThrow('обрыв');
      expect(metrics.calls()).toBe(2);
      expect(metrics.estimated()).toBe(true);
      expect(metrics.tokenCeiling()).toBe(
        2 * (input + Math.ceil(input / 10) + output + Math.ceil(output / 10)),
      );
    });
  });

  it('считает авторов Core по модели и транспорту, сохраняя исходные провайдеры', async () => {
    const settings = {
      models: { fast: 'large', heavy: 'tiny' },
      contextTokens: 8_000,
      budget: {
        requestTokens: 8_000,
        maxOutputTokens: 500,
        safetyMargin: 0.1,
        models: { tiny: { contextTokens: 2_000 } },
      },
    };
    const provider = {
      nodeResearchKey: 'v1',
      complete: vi.fn(async () => ({ text: 'ок', model: 'tiny', finishReason: 'stop' })),
    };
    const core = withCoreChatMetrics({ ...settings, llm: provider });
    const custom = withCoreChatMetrics({ ...settings, customLlm: provider });
    const pair = [{ content: 'роль' }, { content: 'задача' }];
    expect(core.llm?.nodeResearchKey).toBe('v1');
    expect(custom.customLlm?.nodeResearchKey).toBe('v1');
    await withChatMetrics(async (metrics) => {
      await core.llm!.complete({
        tier: 'heavy',
        role: 'engineer',
        system: 'роль',
        user: 'задача',
        maxTokens: 120,
        json: true,
      });
      await custom.customLlm!.complete({
        ...request,
        model: 'large',
        text: 'Что изменилось?',
        tier: 'fast',
        module: 'core',
        maxTokens: 80,
      });
      await provider.complete();
      expect(metrics.calls()).toBe(2);
      expect(provider.complete).toHaveBeenCalledTimes(3);
      expect(metrics.tokenCeiling()).toBe(
        estimateContextMessagesTokens(pair) + 200 + 120 + input + 800 + 80,
      );
    });
  });
});
