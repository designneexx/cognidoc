import type { CustomLlmRequest, CustomLlmResponse } from '@cognidoc/contracts';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { RagConfig } from '../config';
import { ContextWindowExceededError } from '../context-window';
import { createLlm } from '../llm';

/**
 * Проверка окна стоит до отправки, на всех путях: встроенный OpenAI,
 * старый порт `ChatProvider` и единый пользовательский провайдер.
 *
 * Ошибка провайдера о переполнении приходит сырым текстом и не говорит,
 * какой параметр менять. Собственный отказ говорит и стоит дешевле.
 */

const state = vi.hoisted(() => ({ requests: [] as Record<string, unknown>[] }));

vi.mock('openai', () => ({
  default: class {
    chat = {
      completions: {
        create: async (request: Record<string, unknown>) => {
          state.requests.push(request);

          return {
            choices: [{ message: { content: 'ответ' }, finish_reason: 'stop' }],
          };
        },
      },
    };
  },
}));

function config(overrides: Partial<RagConfig> = {}): RagConfig {
  return {
    apiKey: 'key',
    baseURL: 'https://example.test/v1',
    requestTimeoutMs: 1_000,
    contextTokens: 1_000,
    ...overrides,
  } as RagConfig;
}

function message(content: string) {
  return [{ role: 'user' as const, content }];
}

describe('встроенный провайдер', () => {
  beforeEach(() => {
    state.requests.length = 0;
  });

  it('не отправляет запрос сверх окна', async () => {
    const llm = createLlm(config());

    await expect(
      llm.complete({ model: 'm', messages: message('м'.repeat(2_000)) }),
    ).rejects.toThrow(ContextWindowExceededError);
    expect(state.requests).toHaveLength(0);
  });

  it('отправляет запрос, который влезает', async () => {
    const llm = createLlm(config());

    await expect(llm.complete({ model: 'm', messages: message('м'.repeat(1_000)) })).resolves.toBe(
      'ответ',
    );
    expect(state.requests).toHaveLength(1);
  });

  it('учитывает явный потолок ответа в резерве', async () => {
    const llm = createLlm(config());

    await expect(
      llm.complete({ model: 'm', maxTokens: 800, messages: message('м'.repeat(700)) }),
    ).rejects.toThrow(ContextWindowExceededError);
    expect(state.requests).toHaveLength(0);
  });
});

describe('пользовательский транспорт диалога', () => {
  it('проверяет окно до вызова провайдера', async () => {
    const complete = vi.fn(async () => ({ text: 'ответ', stop: 'stop' as const }));
    const llm = createLlm(config(), { complete });

    await expect(
      llm.complete({ model: 'm', messages: message('м'.repeat(2_000)) }),
    ).rejects.toThrow(ContextWindowExceededError);
    expect(complete).not.toHaveBeenCalled();
  });
});

describe('единый пользовательский провайдер', () => {
  it('получает сообщения, текст, модель и режимы', async () => {
    const complete = vi.fn<(request: CustomLlmRequest) => Promise<CustomLlmResponse>>(async () => ({
      text: 'из колбэка',
      finishReason: 'length',
      model: 'custom-model',
      usage: { promptTokens: 3, completionTokens: 2 },
    }));
    const llm = createLlm(config({ contextTokens: 0 }), undefined, { complete });

    const result = await llm.completeFull({
      model: 'answer',
      json: true,
      maxTokens: 100,
      messages: [
        { role: 'system', content: 'система' },
        { role: 'user', content: 'вопрос' },
      ],
    });

    expect(complete).toHaveBeenCalledOnce();
    expect(complete.mock.calls[0]?.[0]).toMatchObject({
      module: 'rag',
      model: 'answer',
      json: true,
      maxTokens: 100,
      text: 'система\n\nвопрос',
    });
    expect(result).toEqual({ text: 'из колбэка', stop: 'length' });
  });

  it('без потока отдаёт текст одним куском', async () => {
    const complete = vi.fn(async () => ({ text: 'целиком', finishReason: 'stop' }));
    const llm = createLlm(config({ contextTokens: 0 }), undefined, { complete });
    const chunks: string[] = [];

    const result = await llm.stream({ model: 'm', messages: [] }, (text) => chunks.push(text));

    expect(chunks).toEqual(['целиком']);
    expect(result).toEqual({ text: 'целиком', stop: 'stop' });
  });

  it('не вызывает провайдера, если запрос не влезает в окно', async () => {
    const complete = vi.fn(async () => ({ text: 'ответ' }));
    const llm = createLlm(config(), undefined, { complete });

    await expect(
      llm.complete({ model: 'm', messages: message('м'.repeat(2_000)) }),
    ).rejects.toThrow('RAG_CONTEXT_TOKENS');
    expect(complete).not.toHaveBeenCalled();
  });
});
