import type { ChatRequest, CustomLlmRequest } from '@cognidoc/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadRagConfig } from '../config';
import { createLlm, type Llm } from '../llm';

const config = (contextTokens = 32_768) =>
  loadRagConfig({ contextTokens, models: { answer: 'test' } });
const request = { model: 'test', messages: [{ role: 'user' as const, content: 'Вопрос' }] };
const methods = ['complete', 'completeFull', 'stream'] as const;
type Method = (typeof methods)[number];

function run(llm: Llm, method: Method) {
  return method === 'stream' ? llm.stream(request, () => {}) : llm[method](request);
}

afterEach(() => vi.unstubAllGlobals());

describe('потолок вывода и выбор провайдера Вики', () => {
  it.each(methods)(
    '%s передаёт резерв по умолчанию обоим пользовательским портам',
    async (method) => {
      const complete = vi.fn(async (params: ChatRequest) => ({ text: String(params.maxTokens) }));
      const custom = vi.fn(async (params: CustomLlmRequest) => ({
        text: String(params.maxTokens),
      }));
      await run(createLlm(config(), { complete }), method);
      await run(createLlm(config(), undefined, { complete: custom }), method);
      expect(complete.mock.calls[0]?.[0].maxTokens).toBe(8192);
      expect(custom.mock.calls[0]?.[0].maxTokens).toBe(8192);
    },
  );

  it.each(methods)(
    '%s сохраняет явный предел вывода и JSON без смены провайдера',
    async (method) => {
      const complete = vi.fn(async (params: ChatRequest) => ({ text: params.model }));
      const llm = createLlm(config(), { complete });
      const params = { ...request, json: true, maxTokens: 2048 };
      await (method === 'stream' ? llm.stream(params, () => {}) : llm[method](params));
      expect(complete.mock.calls[0]?.[0]).toMatchObject({
        model: 'test',
        maxTokens: 2048,
        json: true,
      });
    },
  );

  it.each(methods)(
    '%s не обращается в сеть и не меняет провайдера после его отказа',
    async (method) => {
      const external = vi.fn();
      vi.stubGlobal('fetch', external);
      const refusal = vi.fn(async () => {
        throw Object.assign(new Error('Unsupported parameter: max_tokens'), { status: 400 });
      });
      const other = vi.fn();
      const llm = createLlm(config(), { complete: refusal, stream: refusal }, { complete: other });
      await expect(run(llm, method)).rejects.toThrow('max_tokens');
      expect(refusal).toHaveBeenCalledOnce();
      expect(external).not.toHaveBeenCalled();
      expect(other).not.toHaveBeenCalled();
    },
  );

  it.each(methods)('%s отклоняет подмену модели до вызова любого транспорта', async (method) => {
    const complete = vi.fn();
    const invalid = loadRagConfig({ models: { router: 'private' } });
    await expect(run(createLlm(invalid, { complete }), method)).rejects.toThrow('rag.models');
    await expect(run(createLlm(invalid, undefined, { complete }), method)).rejects.toThrow(
      'rag.models',
    );
    expect(complete).not.toHaveBeenCalled();
  });

  it('окно 72K резервирует место под ответ без изменения имени модели', async () => {
    const complete = vi.fn(async (params: ChatRequest) => ({ text: params.model }));
    await run(createLlm(config(72_000), { complete }), 'stream');
    expect(complete.mock.calls[0]?.[0]).toMatchObject({ model: 'test', maxTokens: 18000 });
  });

  it.each(methods)(
    '%s применяет общий и модельный бюджет к фактическому выходу',
    async (method) => {
      const complete = vi.fn(async (params: ChatRequest) => ({ text: String(params.maxTokens) }));
      const bounded = loadRagConfig({
        contextTokens: 72_000,
        models: { router: 'test', answer: 'test', heavy: 'test' },
        budget: {
          requestTokens: 16_000,
          maxOutputTokens: 8_000,
          models: {
            test: { contextTokens: 12_000, requestTokens: 10_000, maxOutputTokens: 1_500 },
          },
        },
      });
      await run(createLlm(bounded, { complete }), method);

      expect(complete.mock.calls[0]?.[0].maxTokens).toBe(1_500);
    },
  );

  it('не отправляет запрос, если общий потолок не оставляет минимальный ответ', async () => {
    const complete = vi.fn(async () => ({ text: 'ответ' }));
    const bounded = loadRagConfig({
      contextTokens: 32_768,
      models: { router: 'test', answer: 'test', heavy: 'test' },
      budget: { requestTokens: 1, safetyMargin: 0.5 },
    });

    await expect(run(createLlm(bounded, { complete }), 'complete')).rejects.toThrow(
      'минимального места для ответа',
    );
    expect(complete).not.toHaveBeenCalled();
  });

  it('complete отклоняет текст с finish reason length, сохраняя его только как диагностику', async () => {
    const complete = vi.fn(async () => ({ text: '{"partial":', stop: 'length' as const }));
    const llm = createLlm(config(0), { complete });

    await expect(llm.complete({ ...request, json: true })).rejects.toMatchObject({
      name: 'IncompleteResponseError',
      partialText: '{"partial":',
    });
    await expect(llm.completeFull({ ...request, json: true })).resolves.toEqual({
      text: '{"partial":',
      stop: 'length',
    });
  });

  it('complete того же транспорта отклоняет оборванный ответ единого провайдера', async () => {
    const complete = vi.fn(async () => ({ text: 'Часть ответа', finishReason: 'length' }));
    const llm = createLlm(config(0), undefined, { complete });

    await expect(llm.complete(request)).rejects.toMatchObject({
      name: 'IncompleteResponseError',
      partialText: 'Часть ответа',
    });
  });
});
