import type { CustomLlmRequest, CustomLlmResponse } from '@cognidoc/contracts';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthorRole, type Config } from '../config';
import { createProvider } from '../llm/provider';
import { Budget } from '../system/io/budget';
import { S } from '../system/io/json';

/**
 * Адаптер старого `Provider` к порту `LlmProvider`.
 *
 * Срез не должен менять поведение прогона, поэтому проверяется ровно то,
 * что прежняя реализация делала сама: модель выбирается по роли, режим JSON
 * включается по форме ответа, расход учитывается один раз, а пустой ответ —
 * ошибка, а не пустая строка в документации.
 */

const created = vi.hoisted(() => ({
  requests: [] as Record<string, unknown>[],
  reply: 'ответ',
  rejectMaxTokens: false,
}));

vi.mock('openai', () => ({
  default: class {
    chat = {
      completions: {
        create: async (request: Record<string, unknown>) => {
          created.requests.push(request);
          if (created.rejectMaxTokens && request.max_tokens)
            throw Object.assign(new Error('Unsupported parameter: max_tokens'), { status: 400 });
          return {
            choices: [{ message: { content: created.reply }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 7, completion_tokens: 3 },
          };
        },
      },
    };
  },
}));

vi.mock('../system/io/logger', () => ({ warn: vi.fn(), step: vi.fn() }));

const config = {
  apiKey: 'key',
  baseURL: 'https://example.test/v1',
  models: { fast: 'fast-model', heavy: 'heavy-model' },
  requestTimeoutMs: 1_000,
  maxRetries: 2,
} as unknown as Config;

describe('LLM-адаптер', () => {
  beforeEach(() => {
    created.requests.length = 0;
    created.reply = 'ответ';
    created.rejectMaxTokens = false;
  });

  it('берёт модель по роли и включает JSON для структурного ответа', async () => {
    const provider = createProvider(config, new Budget(0));

    const result = await provider.complete({
      role: AuthorRole.Anatomist,
      system: 's',
      user: 'u',
      shape: S.object({ a: S.string() }),
    });

    expect(result).toMatchObject({ text: 'ответ', finishReason: 'stop', model: 'fast-model' });
    expect(created.requests[0]).toMatchObject({
      model: 'fast-model',
      response_format: { type: 'json_object' },
    });
  });

  it('не включает JSON, когда автор пишет прозу', async () => {
    const provider = createProvider(config, new Budget(0));

    await provider.complete({ role: AuthorRole.Writer, system: 's', user: 'u', shape: S.string() });

    expect(created.requests[0]).not.toHaveProperty('response_format');
    expect(created.requests[0]).toMatchObject({ model: 'heavy-model' });
  });

  it('сохраняет резерв вывода при смене max_tokens на max_completion_tokens', async () => {
    created.rejectMaxTokens = true;
    const provider = createProvider({ ...config, contextTokens: 32768 }, new Budget(0));
    await provider.complete({
      role: AuthorRole.Engineer,
      system: 'system',
      user: 'code',
      shape: S.string(),
    });
    expect(created.requests).toHaveLength(2);
    expect(created.requests[0]).toHaveProperty('max_tokens', 8192);
    expect(created.requests[1]).toHaveProperty('max_completion_tokens', 8192);
    expect(created.requests[1]).not.toHaveProperty('max_tokens');
  }, 30000);

  it('учитывает расход ровно один раз', async () => {
    const budget = new Budget(0);
    const provider = createProvider(config, budget);

    await provider.complete({ role: AuthorRole.Critic, system: 's', user: 'u', shape: S.string() });

    expect(budget.snapshot()).toMatchObject({ promptTokens: 7, completionTokens: 3, calls: 1 });
  });

  it('считает пустой ответ ошибкой', async () => {
    created.reply = '   ';
    const provider = createProvider(config, new Budget(0));

    await expect(
      provider.complete({ role: AuthorRole.Critic, system: 's', user: 'u', shape: S.string() }),
    ).rejects.toThrow('critic');
  });

  it('без ключа сообщает, как его задать', () => {
    expect(() => createProvider({ ...config, apiKey: '' }, new Budget(0))).toThrow(
      'OPEN_AI_API_KEY',
    );
  });

  it('не отправляет запрос сверх окна модели', async () => {
    const provider = createProvider({ ...config, contextTokens: 1_000 }, new Budget(0));

    await expect(
      provider.complete({
        role: AuthorRole.Anatomist,
        system: '',
        user: 'м'.repeat(2_000),
        shape: S.string(),
      }),
    ).rejects.toThrow('COGNIDOC_CONTEXT_TOKENS');

    // Провайдер не должен получить даже попытки: ошибка — до HTTP-вызова.
    expect(created.requests).toHaveLength(0);
  }, 30000);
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

  it('считает пустой ответ ошибкой, как встроенный путь', async () => {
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
