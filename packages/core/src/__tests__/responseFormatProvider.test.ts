import type {
  CustomLlmRequest,
  CustomLlmResponse,
  LlmRequest,
  LlmResponse,
} from '@cognidoc/contracts';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthorRole, loadConfig, type Config } from '../config';
import {
  createDryProvider,
  createProvider,
  type CompletionRequest,
  type CompletionResult,
} from '../llm/provider';
import { Budget } from '../system/io/budget';
import { S, stubFromShape } from '../system/io/json';
import { extractXtxt } from '../system/io/xtxt';

const transport = vi.hoisted(() => ({ requests: [] as Record<string, unknown>[], reply: '' }));
vi.mock('openai', () => ({
  default: class {
    chat = {
      completions: {
        create: async (request: Record<string, unknown>) => {
          transport.requests.push(request);
          return { choices: [{ message: { content: transport.reply }, finish_reason: 'stop' }] };
        },
      },
    };
  },
}));

const config = (): Config => ({
  ...loadConfig({}, { contextTokens: 0 }),
  apiKey: 'test-key',
  responseFormat: 'xtxt',
});
const request: CompletionRequest = {
  role: AuthorRole.Classifier,
  system: 'Верни запись XTXT.',
  user: 'Классифицируй файл.',
  shape: S.object({ name: S.string() }),
};

describe('формат структурного ответа в провайдере', () => {
  beforeEach(() => {
    transport.requests.length = 0;
    transport.reply = '';
  });

  it('не отправляет response_format для XTXT и передаёт пустой ответ разборщику', async () => {
    const provider = createProvider(config(), new Budget(0));
    const result = await provider.complete(request);
    expect(result.text).toBe('');
    expect(transport.requests).toHaveLength(1);
    expect(transport.requests[0]).not.toHaveProperty('response_format');
  });

  it('учитывает формат запроса поверх конфига', async () => {
    const provider = createProvider(config(), new Budget(0));
    await provider.complete({ ...request, responseFormat: 'json' });
    expect(transport.requests[0]).toHaveProperty('response_format', { type: 'json_object' });
  });

  it('генерирует разбираемую XTXT-заглушку в сухом прогоне', async () => {
    const shape = S.object({
      entries: S.array(S.object({ path: S.string(), enabled: S.boolean() })),
    });
    const response = await createDryProvider().complete({
      ...request,
      shape,
      responseFormat: 'xtxt',
    });
    expect(extractXtxt(response.text, shape)).toEqual(stubFromShape(shape, request.role));
    expect(response.model).toBe('dry');
  });

  it('передаёт формат старому пользовательскому порту, не отвергая пустую структуру', async () => {
    const complete = vi.fn<(request: CompletionRequest) => Promise<CompletionResult>>(async () => ({
      text: '',
      finishReason: 'stop',
      model: 'fixture',
    }));
    const provider = createProvider({ ...config(), provider: { complete } }, new Budget(0));
    expect((await provider.complete(request)).text).toBe('');
    expect(complete.mock.calls[0]?.[0]).toHaveProperty('responseFormat', 'xtxt');
    await expect(provider.complete({ ...request, shape: S.string() })).rejects.toThrow('пустой');
  });

  it('выключает JSON у внешнего порта и сохраняет ошибку пустой прозы', async () => {
    const complete = vi.fn<(request: LlmRequest) => Promise<LlmResponse>>(async () => ({
      text: '',
      finishReason: 'stop',
      model: 'fixture',
    }));
    const provider = createProvider(config(), new Budget(0), { complete });
    expect((await provider.complete(request)).text).toBe('');
    expect(complete.mock.calls[0]?.[0]).toMatchObject({ json: false, system: request.system });
    await expect(provider.complete({ ...request, shape: S.string() })).rejects.toThrow('пустой');
  });

  it('выключает JSON у общего callback и передаёт пустую структуру для повтора', async () => {
    const complete = vi.fn<(request: CustomLlmRequest) => Promise<CustomLlmResponse>>(async () => ({
      text: ' ',
    }));
    const provider = createProvider(config(), new Budget(0), undefined, { complete });
    expect((await provider.complete(request)).text).toBe(' ');
    expect(complete.mock.calls[0]?.[0]).toMatchObject({ json: false });
    expect(complete.mock.calls[0]?.[0].text).not.toContain('JSON');
    await expect(provider.complete({ ...request, shape: S.string() })).rejects.toThrow('пустой');
  });
});
