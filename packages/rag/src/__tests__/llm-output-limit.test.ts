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
});
