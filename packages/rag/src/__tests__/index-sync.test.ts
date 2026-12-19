import type { BaseEmbedding } from 'llamaindex';
import { describe, expect, it } from 'vitest';
import type { CorpusPage } from '../corpus/types';
import type { IndexStoreConfig } from '../index-store/config';
import { generationOf, syncIndex, type SyncDeps, type SyncOptions } from '../index-store/sync';

/**
 * Публикация поколений проверяется без настоящей базы: интерес не в SQL, а в
 * порядке публикации. Активное поколение меняется только после того, как новое
 * полностью записано, а частично записанное не видно никогда.
 *
 * Пул подменён объектом с `query`/`connect`: настоящий `pg` здесь проверял бы
 * поведение PostgreSQL, а не наш порядок действий.
 */

type State = {
  active: string | undefined;
  generatedAt: string | undefined;
  model: string;
  dimensions: number;
  /** Что записано в «таблицу» поколений. */
  collections: Map<string, unknown[]>;
  /** Поколения, у которых записана документация. */
  documented?: Set<string>;
};

function fakePool(state: State) {
  const queries: string[] = [];

  const client = {
    async query(sql: string, params?: unknown[]): Promise<{ rows: unknown[]; rowCount: number }> {
      queries.push(sql);

      if (sql.includes('pg_advisory_lock') || sql.includes('pg_advisory_unlock')) {
        return { rows: [], rowCount: 1 };
      }

      if (sql.includes('SELECT active_generation')) {
        return {
          rows: state.active
            ? [
                {
                  active_generation: state.active,
                  artifact_generated_at: state.generatedAt ? new Date(state.generatedAt) : null,
                  embed_model: state.model,
                  dimensions: state.dimensions,
                },
              ]
            : [],
          rowCount: state.active ? 1 : 0,
        };
      }

      if (sql.includes('SELECT 1 FROM cognidoc_documentation')) {
        const found = state.documented?.has(String(params?.[1])) ?? false;
        return { rows: found ? [{}] : [], rowCount: found ? 1 : 0 };
      }

      if (sql.includes('INSERT INTO cognidoc_documentation')) {
        state.documented ??= new Set();
        state.documented.add(String(params?.[1]));
        return { rows: [], rowCount: 1 };
      }

      if (sql.includes('DELETE FROM cognidoc_documentation')) {
        state.documented?.delete(String(params?.[1]));
        return { rows: [], rowCount: 1 };
      }

      if (sql.includes('INSERT INTO cognidoc_index_state')) {
        state.active = String(params?.[0 + 1]);
        state.generatedAt = String(params?.[2]);
        state.model = String(params?.[3]);
        state.dimensions = Number(params?.[4]);

        return { rows: [], rowCount: 1 };
      }

      return { rows: [], rowCount: 0 };
    },
    release(): void {},
  };

  return {
    queries,
    async query(sql: string, params?: unknown[]) {
      return client.query(sql, params);
    },
    async connect() {
      return client;
    },
  };
}

function config(overrides: Partial<IndexStoreConfig> = {}): IndexStoreConfig {
  return {
    projectId: 'proj',
    databaseURL: 'postgres://localhost/test',
    embedding: {
      model: 'text-embedding-3-small',
      dimensions: 1536,
      apiKey: 'k',
      baseURL: undefined,
    },
    tableName: 'cognidoc_embeddings_1536',
    chunkSize: 512,
    chunkOverlap: 64,
    topK: 24,
    generationTtlMs: 0,
    ...overrides,
  };
}

/** Модель-заглушка: вектор фиксированной длины, без сети. */
const embedding = {
  async getTextEmbeddingsBatch(texts: string[]) {
    return texts.map(() => [0.1, 0.2, 0.3]);
  },
} as unknown as BaseEmbedding;

function pages(): CorpusPage[] {
  return [
    {
      path: 'src/a.ts',
      title: 'A',
      summary: 'назначение',
      text: 'страница про проверку доказательств',
      brief: '',
      nodes: [],
      capabilities: ['Проверка'],
      kind: 'page',
    },
  ];
}

/** Запись, которая падает на указанном вызове: так проверяется частичный сбой. */
function deps(state: State, failOn?: number): SyncDeps & { written: string[]; cleared: string[] } {
  const written: string[] = [];
  const cleared: string[] = [];
  let calls = 0;

  return {
    written,
    cleared,
    async write(collection, nodes) {
      calls++;
      if (failOn !== undefined && calls === failOn) throw new Error('сбой записи');

      written.push(collection);
      state.collections.set(collection, [...(state.collections.get(collection) ?? []), ...nodes]);
    },
    async clear(collection) {
      cleared.push(collection);
      state.collections.delete(collection);
    },
  };
}

function options(state: State, generatedAt: string): SyncOptions {
  return {
    config: config(),
    pool: fakePool(state) as never,
    pages: pages(),
    generatedAt,
    documentation: JSON.stringify({ project: 'proj', generatedAt, pages: {} }),
    splitOptions: { chunkSize: 40, chunkOverlap: 4 },
    emitter: embedding,
  };
}

/**
 * Пул разделяется между вызовом и проверкой: состояние живёт в `state`,
 * поэтому проверять можно его, а не внутренности пула.
 */
function sharedOptions(state: State, generatedAt: string): SyncOptions {
  const pool = fakePool(state);

  return { ...options(state, generatedAt), pool: pool as never };
}

describe('поколения индекса', () => {
  it('пишет векторы порциями с обратным давлением и подтверждает только записанное', async () => {
    const state: State = {
      active: undefined,
      generatedAt: undefined,
      model: '',
      dimensions: 0,
      collections: new Map(),
    };
    const request = sharedOptions(state, '2026-12-17T12:00:00.000Z');
    request.pages = Array.from({ length: 130 }, (_, i) => ({
      ...pages()[0]!,
      path: 'src/' + i + '.ts',
    }));
    const order: string[] = [];
    const saved: number[] = [];
    const store = deps(state);
    const write = store.write;
    store.write = async (collection, nodes) => {
      order.push('write ' + nodes.length);
      await write(collection, nodes);
    };
    request.emitter = {
      embedBatchSize: 64,
      async getTextEmbeddingsBatch(texts: string[]) {
        order.push('embed ' + texts.length);
        return texts.map(() => [0.1]);
      },
    } as unknown as BaseEmbedding;
    request.progress = (event) => {
      if (event.stage === 'vectors') {
        expect(event.total).toBe(130);
        const stored = [...state.collections.values()][0]?.length ?? 0;
        expect(event.done).toBe(stored);
        if (saved.at(-1) !== event.done) {
          saved.push(event.done);
          if (event.done) expect(event.message).toContain('src/' + (event.done - 1) + '.ts');
        }
        expect(state.active).toBeUndefined();
      }
    };
    await syncIndex(request, store);
    expect(order).toEqual(['embed 64', 'write 64', 'embed 64', 'write 64', 'embed 2', 'write 2']);
    expect(saved).toEqual([0, 64, 128, 130]);
  });

  it('при сбое второй порции --force не меняет видимую коллекцию и её идентификаторы', async () => {
    const state: State = {
      active: undefined,
      generatedAt: undefined,
      model: '',
      dimensions: 0,
      collections: new Map(),
    };
    const request = sharedOptions(state, '2026-12-17T12:00:00.000Z');
    request.pages.push({ ...pages()[0]!, path: 'src/b.ts' });
    request.emitter = { ...embedding, embedBatchSize: 1 } as BaseEmbedding;
    const current = (await syncIndex(request, deps(state)))!.generation;
    const original = state.collections.get(current)!;
    const partial = deps(state, 2);
    const confirmed: number[] = [];
    await expect(
      syncIndex(
        {
          ...request,
          force: true,
          progress: (e) => {
            if (e.stage === 'vectors') confirmed.push(e.done);
          },
        },
        partial,
      ),
    ).rejects.toThrow('сбой записи');
    expect(Math.max(...confirmed)).toBe(1);
    expect(state.active).toBe(current);
    expect(state.collections.get(current)).toBe(original);
    const pending = state.collections.get(partial.written[0]!)!;
    const id = (node: unknown) => (node as { id_: string }).id_;
    expect(original.map(id)).not.toContain(id(pending[0]));
    const next = await syncIndex({ ...request, force: true }, deps(state));
    expect(state.active).toBe(next?.generation);
    expect(state.collections.get(next!.generation)).toHaveLength(2);
    expect(await syncIndex(request, deps(state))).toBeUndefined();
  });

  it('не записывает неполный ответ поставщика эмбеддингов', async () => {
    const state: State = {
      active: undefined,
      generatedAt: undefined,
      model: '',
      dimensions: 0,
      collections: new Map(),
    };
    const request = sharedOptions(state, '2026-12-17T12:00:00.000Z');
    request.emitter = {
      async getTextEmbeddingsBatch() {
        return [];
      },
    } as unknown as BaseEmbedding;
    const store = deps(state);
    await expect(syncIndex(request, store)).rejects.toThrow('неполную порцию');
    expect(store.written).toEqual([]);
    expect(state.active).toBeUndefined();
  });

  it('различает узловую и файловую публикации с одной меткой времени', async () => {
    const state: State = {
      active: undefined,
      generatedAt: undefined,
      model: '',
      dimensions: 0,
      collections: new Map(),
    };
    const write = deps(state);
    const request = sharedOptions(state, '2026-12-17T12:00:00.000Z');
    const file = await syncIndex(request, write);
    const graph = await syncIndex({ ...request, nodeGraph: true }, write);
    expect(graph?.generation).not.toBe(file?.generation);
    expect(state.active).toBe(graph?.generation);
    expect(await syncIndex({ ...request, nodeGraph: true }, write)).toBeUndefined();
    expect(write.written).toHaveLength(2);
  });
  it('смена semantic/lexical не путает поколения одного артефакта и не вызывает эмбеддинг в lexical', async () => {
    const state: State = {
      active: undefined,
      generatedAt: undefined,
      model: '',
      dimensions: 0,
      collections: new Map(),
    };
    const write = deps(state);
    const request = sharedOptions(state, '2026-12-17T12:00:00.000Z');
    const semantic = await syncIndex(request, write);
    const lexicalRequest = {
      ...request,
      emitter: undefined,
      config: { ...request.config, searchMode: 'lexical' as const },
    };
    const lexical = await syncIndex(lexicalRequest, write);
    expect(lexical?.generation).not.toBe(semantic?.generation);
    expect(write.written).toEqual([semantic?.generation]);
    expect(write.cleared).toEqual([semantic?.generation]);
    expect(state.dimensions).toBe(0);
    expect(state.collections.has(semantic!.generation)).toBe(true);
    expect(await syncIndex(lexicalRequest, write)).toBeUndefined();
    const restored = await syncIndex(request, write);
    expect(restored?.generation).toBe(semantic?.generation);
    expect(write.written).toHaveLength(2);
    expect(state.documented?.has(lexical!.generation)).toBe(false);
  });

  it('новое лексическое поколение удаляет только прежнюю документацию после публикации', async () => {
    const state: State = {
      active: undefined,
      generatedAt: undefined,
      model: '',
      dimensions: 0,
      collections: new Map(),
    };
    const write = deps(state);
    const base = sharedOptions(state, '2026-12-17T12:00:00.000Z');
    const request = {
      ...base,
      emitter: undefined,
      config: { ...base.config, searchMode: 'lexical' as const },
    };
    const old = await syncIndex(request, write);
    const next = await syncIndex({ ...request, generatedAt: '2026-12-17T13:00:00.000Z' }, write);
    expect(state.documented?.has(old!.generation)).toBe(false);
    expect(state.documented?.has(next!.generation)).toBe(true);
    expect(write.written).toEqual([]);
    expect(write.cleared).toEqual([]);
  });
  it('имя поколения содержит проект и отпечаток артефакта', () => {
    const first = generationOf('proj', '2026-11-12T05:32:16.794Z');
    const second = generationOf('proj', '2026-11-12T05:32:17.000Z');

    expect(first).toContain('proj:');
    expect(first).not.toBe(second);
  });

  it('публикует поколение и переключает указатель после записи', async () => {
    const state: State = {
      active: undefined,
      generatedAt: undefined,
      model: 'text-embedding-3-small',
      dimensions: 1536,
      collections: new Map(),
    };
    const write = deps(state);

    const result = await syncIndex(sharedOptions(state, '2026-11-12T05:32:16.794Z'), write);

    expect(result?.generation).toBe(generationOf('proj', '2026-11-12T05:32:16.794Z'));
    expect(write.written).toEqual([result?.generation]);
    expect(state.active).toBe(result?.generation);
  });

  it('не переключает указатель, если запись упала: старое поколение остаётся активным', async () => {
    const state: State = {
      active: 'proj:old',
      generatedAt: '2026-11-01T00:00:00.000Z',
      model: 'text-embedding-3-small',
      dimensions: 1536,
      collections: new Map([['proj:old', ['старое']]]),
    };
    const write = deps(state, 1);

    await expect(
      syncIndex(sharedOptions(state, '2026-11-12T05:32:16.794Z'), write),
    ).rejects.toThrow('сбой записи');

    expect(state.active).toBe('proj:old');
    expect(state.collections.get('proj:old')).toEqual(['старое']);
  });

  it('не трогает активное поколение, если артефакт и модель не менялись', async () => {
    const generatedAt = '2026-11-12T05:32:16.794Z';
    const state: State = {
      active: generationOf('proj', generatedAt),
      generatedAt,
      model: 'text-embedding-3-small',
      dimensions: 1536,
      collections: new Map(),
      documented: new Set([generationOf('proj', generatedAt)]),
    };
    const write = deps(state);

    const result = await syncIndex(sharedOptions(state, generatedAt), write);

    expect(result).toBeUndefined();
    expect(write.written).toEqual([]);
  });

  it('переиндексирует при смене модели, даже если артефакт тот же', async () => {
    const generatedAt = '2026-11-12T05:32:16.794Z';
    const state: State = {
      active: generationOf('proj', generatedAt),
      generatedAt,
      model: 'другая-модель',
      dimensions: 1536,
      collections: new Map(),
    };
    const write = deps(state);

    const result = await syncIndex(sharedOptions(state, generatedAt), write);

    expect(result).toBeDefined();
  });

  it('чистит старое поколение только после публикации нового', async () => {
    const state: State = {
      active: 'proj:old',
      generatedAt: '2026-11-01T00:00:00.000Z',
      model: 'text-embedding-3-small',
      dimensions: 1536,
      collections: new Map([['proj:old', ['старое']]]),
    };
    const write = deps(state);

    const result = await syncIndex(sharedOptions(state, '2026-11-12T05:32:16.794Z'), write);

    expect(write.cleared).toContain('proj:old');
    expect(state.collections.has('proj:old')).toBe(false);
    expect(state.collections.has(result!.generation)).toBe(true);
  });

  it('изолирует проекты: имя поколения начинается с проекта', async () => {
    const state: State = {
      active: undefined,
      generatedAt: undefined,
      model: 'text-embedding-3-small',
      dimensions: 1536,
      collections: new Map(),
    };
    const optionsA = { ...sharedOptions(state, '2026-11-12T05:32:16.794Z') };
    const write = deps(state);

    const a = await syncIndex({ ...optionsA, config: config({ projectId: 'project-a' }) }, write);
    const b = await syncIndex(
      { ...optionsA, config: config({ projectId: 'project-b' }) },
      deps(state),
    );

    expect(a?.generation.startsWith('project-a:')).toBe(true);
    expect(b?.generation.startsWith('project-b:')).toBe(true);
  });

  it('отказывается индексировать пустой корпус вместо пустого поколения', async () => {
    const state: State = {
      active: undefined,
      generatedAt: undefined,
      model: 'text-embedding-3-small',
      dimensions: 1536,
      collections: new Map(),
    };
    const write = deps(state);

    await expect(
      syncIndex({ ...sharedOptions(state, '2026-11-12T05:32:16.794Z'), pages: [] }, write),
    ).rejects.toThrow('корпус пуст');
  });

  it('публикует документацию той же транзакцией, что и указатель', async () => {
    const state: State = {
      active: undefined,
      generatedAt: undefined,
      model: 'text-embedding-3-small',
      dimensions: 1536,
      collections: new Map(),
    };
    const options = sharedOptions(state, '2026-11-12T05:32:16.794Z');
    const queries = (options.pool as unknown as { queries: string[] }).queries;

    const result = await syncIndex(options, deps(state));

    const at = (needle: string): number => queries.findIndex((sql) => sql.includes(needle));
    expect(state.documented?.has(result!.generation)).toBe(true);
    expect(at('BEGIN')).toBeLessThan(at('INSERT INTO cognidoc_documentation'));
    expect(at('INSERT INTO cognidoc_documentation')).toBeLessThan(
      at('INSERT INTO cognidoc_index_state'),
    );
    expect(at('INSERT INTO cognidoc_index_state')).toBeLessThan(at('COMMIT'));
  });

  it('не публикует документацию нового поколения, если запись векторов упала', async () => {
    const state: State = {
      active: 'proj:old',
      generatedAt: '2026-11-01T00:00:00.000Z',
      model: 'text-embedding-3-small',
      dimensions: 1536,
      collections: new Map([['proj:old', ['старое']]]),
      documented: new Set(['proj:old']),
    };

    await expect(
      syncIndex(sharedOptions(state, '2026-11-12T05:32:16.794Z'), deps(state, 1)),
    ).rejects.toThrow('сбой записи');

    expect([...(state.documented ?? [])]).toEqual(['proj:old']);
  });

  it('убирает документацию старого поколения вместе с его векторами', async () => {
    const state: State = {
      active: 'proj:old',
      generatedAt: '2026-11-01T00:00:00.000Z',
      model: 'text-embedding-3-small',
      dimensions: 1536,
      collections: new Map([['proj:old', ['старое']]]),
      documented: new Set(['proj:old']),
    };

    const result = await syncIndex(sharedOptions(state, '2026-11-12T05:32:16.794Z'), deps(state));

    expect([...(state.documented ?? [])]).toEqual([result!.generation]);
  });

  it('дописывает документацию в актуальное поколение без повторных эмбеддингов', async () => {
    const generatedAt = '2026-11-12T05:32:16.794Z';
    const state: State = {
      active: generationOf('proj', generatedAt),
      generatedAt,
      model: 'text-embedding-3-small',
      dimensions: 1536,
      collections: new Map(),
    };
    const write = deps(state);

    const result = await syncIndex(sharedOptions(state, generatedAt), write);

    expect(result?.documentationOnly).toBe(true);
    expect(write.written).toEqual([]);
    expect(state.documented?.has(generationOf('proj', generatedAt))).toBe(true);
  });
});
