import type { ChatRequest, ChatResponse } from '@cognidoc/contracts';
import { describe, expect, it, vi } from 'vitest';
import { loadRagConfig } from '../config';
import { loadIndexStoreConfig, tableFor } from '../index-store/config';
import { providedEmbedding } from '../index-store/embeddingProvider';
import { createLlm } from '../llm';

/**
 * Настройки RAG и пользовательский транспорт диалога.
 *
 * Главное, что здесь проверяется: провайдер из конфига действительно
 * используется, а не просто принимается схемой. Поэтому вызовы идут через
 * настоящий `createLlm` и возвращаются к `complete`/`stream` провайдера.
 */

function withEnv<T>(vars: Record<string, string | undefined>, run: () => T): T {
  const saved = new Map<string, string | undefined>();

  for (const [name, value] of Object.entries(vars)) {
    saved.set(name, process.env[name]);
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }

  try {
    return run();
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

const CLEAN = {
  LLM_MODEL_FAST: undefined,
  LLM_MODEL_HEAVY: undefined,
  RAG_ROUTER_MODEL: undefined,
  RAG_ANSWER_MODEL: undefined,
  RAG_HEAVY_MODEL: undefined,
  RAG_MAX_PAGES: undefined,
  RAG_MAX_ROUNDS: undefined,
  RAG_BASE_URL: undefined,
  OPEN_AI_BASE_URL: undefined,
  OPENAI_BASE_URL: undefined,
  OPENAI_MODEL: undefined,
};

describe('настройки RAG', () => {
  it('не выбирает модель или API по окружению', () => {
    const config = withEnv(
      {
        ...CLEAN,
        OPEN_AI_API_KEY: 'not-used',
        OPENAI_API_KEY: 'also-not-used',
        OPEN_AI_BASE_URL: 'https://unconfigured.invalid',
        OPENAI_BASE_URL: 'https://unconfigured.invalid',
        RAG_BASE_URL: 'https://unconfigured.invalid',
        RAG_ROUTER_MODEL: 'env-router',
        RAG_HEAVY_MODEL: 'env-heavy',
        RAG_ANSWER_MODEL: 'env-answer',
        LLM_MODEL_FAST: 'env-fast',
        LLM_MODEL_HEAVY: 'env-heavy',
        OPENAI_MODEL: 'env-openai',
      },
      () => loadRagConfig(),
    );
    expect(config).not.toHaveProperty('baseURL');
    expect(config).not.toHaveProperty('apiKey');
    expect([config.routerModel, config.answerModel, config.heavyModel]).toEqual(['', '', '']);
    expect(config.maxPages).toBe(10);
    expect(config.maxRounds).toBe(2);
  });

  it('модели из конфига важнее окружения', () => {
    const config = withEnv({ ...CLEAN, RAG_ROUTER_MODEL: 'env-router' }, () =>
      loadRagConfig({ models: { router: 'cfg-router', answer: 'cfg-answer', heavy: 'cfg-heavy' } }),
    );

    expect(config.routerModel).toBe('cfg-router');
    expect(config.answerModel).toBe('cfg-answer');
  });

  it('с одной явно заданной моделью все роли используют только её', () => {
    const config = loadRagConfig({ models: { answer: 'local' } });
    expect([config.routerModel, config.answerModel, config.heavyModel]).toEqual([
      'local',
      'local',
      'local',
    ]);
  });

  it('при нескольких моделях требует определить каждую роль', () => {
    const provider = { complete: vi.fn() };
    expect(() => loadRagConfig({ provider })).toThrow('rag.models');
    expect(() => loadRagConfig({ provider, models: { answer: 'one', heavy: 'two' } })).toThrow(
      'rag.models',
    );
    expect(provider.complete).not.toHaveBeenCalled();
  });

  it('пределы из конфига доезжают до конфигурации', () => {
    const config = withEnv(CLEAN, () =>
      loadRagConfig({ maxPages: 3, maxRounds: 1, contextCharBudget: 5000 }),
    );

    expect(config.maxPages).toBe(3);
    expect(config.maxRounds).toBe(1);
    expect(config.contextCharBudget).toBe(5000);
  });
});

describe('пользовательский транспорт диалога', () => {
  it('использует провайдер без ключа', async () => {
    const complete = vi.fn<(request: ChatRequest) => Promise<ChatResponse>>(async () => ({
      text: 'ответ провайдера',
      stop: 'stop' as const,
    }));

    const llm = withEnv({ ...CLEAN, OPEN_AI_API_KEY: undefined, OPENAI_API_KEY: undefined }, () =>
      createLlm(loadRagConfig({ models: { answer: 'any' } }), { complete }),
    );

    await expect(
      llm.complete({ model: 'any', messages: [{ role: 'user', content: 'вопрос' }] }),
    ).resolves.toBe('ответ провайдера');

    expect(complete).toHaveBeenCalledOnce();
    expect(complete.mock.calls[0]?.[0]).toMatchObject({
      model: 'any',
      messages: [{ role: 'user', content: 'вопрос' }],
    });
  });

  it('передаёт потолок ответа и режим JSON', async () => {
    const complete = vi.fn<(request: ChatRequest) => Promise<ChatResponse>>(async () => ({
      text: '{}',
      stop: 'stop' as const,
    }));

    const llm = createLlm(loadRagConfig({ models: { answer: 'm' } }), { complete });

    await llm.complete({ model: 'm', json: true, maxTokens: 100, messages: [] });

    expect(complete.mock.calls[0]?.[0]).toMatchObject({ json: true, maxTokens: 100 });
  });

  it('без потока отдаёт текст одним куском', async () => {
    const complete = vi.fn<(request: ChatRequest) => Promise<ChatResponse>>(async () => ({
      text: 'целиком',
      stop: 'length' as const,
    }));
    const llm = createLlm(loadRagConfig({ models: { answer: 'm' } }), { complete });
    const chunks: string[] = [];

    const result = await llm.stream({ model: 'm', messages: [] }, (text) => chunks.push(text));

    expect(chunks).toEqual(['целиком']);
    expect(result).toEqual({ text: 'целиком', stop: 'length' });
  });

  it('с потоком вызывает stream провайдера', async () => {
    const stream = vi.fn(async (_request: ChatRequest, onDelta: (text: string) => void) => {
      onDelta('раз');
      onDelta('два');

      return { text: 'раздва', stop: 'stop' as const };
    });

    const llm = createLlm(loadRagConfig({ models: { answer: 'm' } }), {
      complete: vi.fn(),
      stream,
    });
    const chunks: string[] = [];

    const result = await llm.stream({ model: 'm', messages: [] }, (text) => chunks.push(text));

    expect(chunks).toEqual(['раз', 'два']);
    expect(result.text).toBe('раздва');
    expect(stream).toHaveBeenCalledOnce();
  });

  it('без провайдера отвергает даже вручную подставленные ключ и URL', () => {
    const config = {
      ...loadRagConfig({ models: { answer: 'model' } }),
      apiKey: 'unused',
      baseURL: 'https://unused.invalid',
    };
    expect(() => createLlm(config)).toThrow('rag.provider');
  });
});

describe('настройки базы и эмбеддингов', () => {
  const databaseURL = 'postgres://localhost/db';

  it('без базы индекс выключен', () => {
    expect(loadIndexStoreConfig('.', {}, {})).toBeUndefined();
  });

  it('адрес базы берётся из конфига, если нет в окружении', () => {
    const config = loadIndexStoreConfig(
      '.',
      { OPEN_AI_API_KEY: 'k' },
      {
        database: { url: databaseURL },
      },
    );

    expect(config?.databaseURL).toBe(databaseURL);
  });

  it('параметры из конфига важнее окружения', () => {
    const config = loadIndexStoreConfig(
      '.',
      { COGNIDOC_DATABASE_URL: databaseURL, OPEN_AI_API_KEY: 'k', COGNIDOC_TOP_K: '5' },
      { database: { chunkSize: 256, chunkOverlap: 32, topK: 9, projectId: 'proj' } },
    );

    expect(config).toMatchObject({ chunkSize: 256, chunkOverlap: 32, topK: 9, projectId: 'proj' });
  });

  it('свой поставщик векторов включает семантический режим', () => {
    const embedding = { model: 'local', dimensions: 8, embed: async () => [[0]] };
    const config = loadIndexStoreConfig('.', {}, { database: { url: databaseURL }, embedding });

    expect(config?.searchMode).toBe('semantic');
    expect(config?.embedding.provider).toBe(embedding);
    expect(config?.embedding.dimensions).toBe(8);
    expect(config?.tableName).toBe(tableFor(8));
  });

  it('явный lexical отключает даже настроенный провайдер', () => {
    const embedding = { model: 'local', dimensions: 8, embed: vi.fn() };
    const config = loadIndexStoreConfig(
      '.',
      {},
      { database: { url: databaseURL, searchMode: 'lexical' }, embedding },
    );
    expect(config?.embedding.provider).toBeUndefined();
    expect(config?.embedding.dimensions).toBe(0);
  });
});

describe('адаптер пользовательского эмбеддинга', () => {
  it('без провайдера адаптера нет', () => {
    expect(providedEmbedding(undefined)).toBeUndefined();
  });

  it('батч отдаётся провайдеру целиком', async () => {
    const embed = vi.fn(async (texts: string[]) => texts.map(() => [1, 2]));
    const adapter = providedEmbedding({ model: 'm', dimensions: 2, embed });

    await expect(adapter?.getTextEmbeddings(['a', 'b', 'c'])).resolves.toEqual([
      [1, 2],
      [1, 2],
      [1, 2],
    ]);
    expect(embed.mock.calls[0]?.[0]).toEqual(['a', 'b', 'c']);
  });

  it('несовпадение количества векторов — ошибка, а не тихая подмена', async () => {
    const adapter = providedEmbedding({ model: 'm', dimensions: 2, embed: async () => [[1, 2]] });

    await expect(adapter?.getTextEmbeddings(['a', 'b'])).rejects.toThrow('2 текстов');
  });

  it('одиночный текст идёт через тот же провайдер', async () => {
    const embed = vi.fn(async () => [[7, 8]]);
    const adapter = providedEmbedding({ model: 'm', dimensions: 2, embed });

    await expect(adapter?.getTextEmbedding('вопрос')).resolves.toEqual([7, 8]);
  });
});
