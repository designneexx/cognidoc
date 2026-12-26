import {
  estimateContextMessagesTokens,
  type CustomLlmRequest,
  type CustomLlmResponse,
} from '@cognidoc/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthorRole, loadConfig } from '../config';
import { createProvider } from '../llm/provider';
import { Budget } from '../system/io/budget';
import { S } from '../system/io/json';

const config = loadConfig(
  {},
  {
    models: { fast: 'fast-model', heavy: 'heavy-model' },
    contextTokens: 0,
  },
);
const prompt = { role: AuthorRole.Writer, system: 's', user: 'u', shape: S.string() };
const reply = { text: 'ответ', finishReason: 'stop', model: 'fixture' };

describe('выход к модели', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('не создаёт сетевой транспорт по переменным окружения', () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    vi.stubEnv('OPEN_AI_API_KEY', 'test');
    vi.stubEnv('OPEN_AI_BASE_URL', 'http://ignored.invalid');
    vi.stubEnv('LLM_MODEL_FAST', 'ignored');
    expect(() => createProvider(loadConfig(), new Budget(0))).toThrow('core.llm');
    expect(() => createProvider(config, new Budget(0))).toThrow('core.llm');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('без имён моделей не вызывает пользовательские транспорты', () => {
    const complete = vi.fn();
    const budget = new Budget(0);
    expect(() => createProvider(loadConfig(), budget, { complete })).toThrow('core.models');
    expect(() => createProvider(loadConfig(), budget, undefined, { complete })).toThrow(
      'core.models',
    );
    expect(complete).not.toHaveBeenCalled();
  });

  it('при отказе явно заданного порта не переключается на другой транспорт', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const complete = vi.fn().mockRejectedValue(new Error('offline'));
    const other = { complete: vi.fn() };
    const provider = createProvider(config, new Budget(0), { complete }, other);
    await expect(provider.complete(prompt)).rejects.toThrow('offline');
    expect(complete).toHaveBeenCalledTimes(1);
    expect(other.complete).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('передаёт тип задачи, формат и резерв ответа только выбранному порту', async () => {
    const complete = vi.fn().mockResolvedValue(reply);
    const provider = createProvider({ ...config, contextTokens: 32768 }, new Budget(0), {
      complete,
    });
    await provider.complete({
      ...prompt,
      role: AuthorRole.Anatomist,
      shape: S.object({ a: S.string() }),
    });
    await provider.complete({ ...prompt, maxTokens: 123 });
    await provider.complete({ ...prompt, maxTokens: 12_000 });
    expect(complete.mock.calls[0]?.[0]).toMatchObject({
      tier: 'fast',
      json: true,
      maxTokens: 8192,
    });
    expect(complete.mock.calls[1]?.[0]).toMatchObject({
      tier: 'heavy',
      json: false,
      maxTokens: 123,
    });
    expect(complete.mock.calls[2]?.[0].maxTokens).toBe(12_000);
  });

  it('ограничивает явный выход оставшимся местом после собранного входа', async () => {
    const complete = vi.fn().mockResolvedValue(reply);
    const provider = createProvider(
      {
        ...config,
        contextTokens: 32_768,
        budget: { requestTokens: 16_000, maxOutputTokens: 6_000 },
      },
      new Budget(0),
      { complete },
    );

    const system = Array.from({ length: 3_000 }, (_, index) => `слово${index} `).join('');
    const input = estimateContextMessagesTokens([{ content: system }, { content: 'u' }]);
    await provider.complete({ ...prompt, system, user: 'u', maxTokens: 6_000 });

    expect(complete.mock.calls[0]?.[0].maxTokens).toBe(Math.min(6_000, 16_000 - 1_600 - input));
  });

  it('ограничивает ответ потолком output и оставляет вход в общем бюджете', async () => {
    const complete = vi.fn().mockResolvedValue(reply);
    const provider = createProvider(
      {
        ...config,
        contextTokens: 32_768,
        budget: { requestTokens: 4_000, maxOutputTokens: 700 },
      },
      new Budget(0),
      { complete },
    );

    await provider.complete(prompt);

    expect(complete.mock.calls[0]?.[0].maxTokens).toBe(700);
    await expect(provider.complete({ ...prompt, user: 'м'.repeat(12_000) })).rejects.toThrow(
      'COGNIDOC_MAX_TOKENS',
    );
    expect(complete).toHaveBeenCalledOnce();
  });

  it('учитывает расход ровно один раз', async () => {
    const budget = new Budget(0);
    const provider = createProvider(config, budget, {
      complete: async () => ({ ...reply, usage: { promptTokens: 7, completionTokens: 3 } }),
    });
    await provider.complete(prompt);
    expect(budget.snapshot()).toMatchObject({ promptTokens: 7, completionTokens: 3, calls: 1 });
  });

  it('не отправляет запрос сверх окна модели', async () => {
    const complete = vi.fn();
    const provider = createProvider({ ...config, contextTokens: 1_000 }, new Budget(0), {
      complete,
    });
    await expect(provider.complete({ ...prompt, user: 'м'.repeat(2_000) })).rejects.toThrow(
      'COGNIDOC_CONTEXT_TOKENS',
    );
    expect(complete).not.toHaveBeenCalled();
  });
});

describe('единый пользовательский провайдер', () => {
  it('получает сообщения, текст, роль и тир', async () => {
    const calls: CustomLlmRequest[] = [];
    const custom = {
      async complete(request: CustomLlmRequest): Promise<CustomLlmResponse> {
        calls.push(request);

        return {
          text: 'из колбэка',
          usage: { promptTokens: 4, completionTokens: 2 },
        };
      },
    };

    const budget = new Budget(0);
    const provider = createProvider(config, budget, undefined, custom);
    const result = await provider.complete({
      role: AuthorRole.Writer,
      system: 'система',
      user: 'вопрос',
      shape: S.string(),
      label: 'файл',
    });

    expect(result).toMatchObject({
      text: 'из колбэка',
      finishReason: 'stop',
      model: 'heavy-model',
    });
    expect(calls[0]).toMatchObject({
      module: 'core',
      model: 'heavy-model',
      role: 'writer',
      tier: 'heavy',
      text: 'система\n\nвопрос',
      json: false,
      label: 'файл',
    });
    expect(calls[0]?.messages).toEqual([
      { role: 'system', content: 'система' },
      { role: 'user', content: 'вопрос' },
    ]);
    expect(budget.snapshot()).toMatchObject({ promptTokens: 4, completionTokens: 2 });
  });

  it('считает пустой ответ ошибкой', async () => {
    const custom = {
      async complete(): Promise<CustomLlmResponse> {
        return { text: '   ' };
      },
    };

    const provider = createProvider(config, new Budget(0), undefined, custom);

    await expect(
      provider.complete({ role: AuthorRole.Critic, system: 's', user: 'u', shape: S.string() }),
    ).rejects.toThrow('critic');
  });

  it('не отправляет запрос сверх окна и в этот путь', async () => {
    const complete = vi.fn<(request: CustomLlmRequest) => Promise<CustomLlmResponse>>();
    const provider = createProvider({ ...config, contextTokens: 1_000 }, new Budget(0), undefined, {
      complete,
    });

    await expect(
      provider.complete({
        role: AuthorRole.Anatomist,
        system: '',
        user: 'м'.repeat(2_000),
        shape: S.string(),
      }),
    ).rejects.toThrow('COGNIDOC_CONTEXT_TOKENS');

    expect(complete).not.toHaveBeenCalled();
  });
});
