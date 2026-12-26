import {
  estimateContextMessagesTokens,
  type ChatRequest,
  type CustomLlmRequest,
  type CustomLlmResponse,
} from '@cognidoc/contracts';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { loadRagConfig, type RagConfig } from '../config';
import { ContextWindowExceededError } from '../context-window';
import { createLlm } from '../llm';

function config(overrides: Partial<RagConfig> = {}): RagConfig {
  return {
    ...loadRagConfig({
      models: { router: 'm', heavy: 'm', answer: 'answer' },
      contextTokens: 1_000,
    }),
    ...overrides,
  };
}

function message(content: string) {
  return [{ role: 'user' as const, content }];
}

describe('окно явного провайдера Вики', () => {
  const complete = vi.fn(async () => ({ text: 'ответ' }));
  beforeEach(() => {
    complete.mockClear();
  });

  it('не отправляет запрос сверх окна', async () => {
    const llm = createLlm(config(), { complete });

    await expect(
      llm.complete({ model: 'm', messages: message('м'.repeat(2_000)) }),
    ).rejects.toThrow(ContextWindowExceededError);
    expect(complete).not.toHaveBeenCalled();
  });

  it('отправляет запрос, который влезает', async () => {
    const llm = createLlm(config(), { complete });

    await expect(llm.complete({ model: 'm', messages: message('м'.repeat(300)) })).resolves.toBe(
      'ответ',
    );
    expect(complete).toHaveBeenCalledOnce();
  });

  it('уменьшает явный потолок ответа до остатка после входа и запаса', async () => {
    const provider = vi.fn(async (req: ChatRequest) => ({ text: String(req.maxTokens) }));
    const llm = createLlm(config(), { complete: provider });
    const messages = message('м'.repeat(700));
    const remaining = 1000 - 100 - estimateContextMessagesTokens(messages);

    await llm.complete({ model: 'm', maxTokens: 800, messages });
    expect(remaining).toBeGreaterThan(0);
    expect(remaining).toBeLessThan(800);
    expect(provider.mock.calls[0]?.[0].maxTokens).toBe(remaining);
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
