import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createDocIndex } from '../index-store';
import { loadIndexStoreConfig } from '../index-store/config';

const mocks = vi.hoisted(() => ({
  pool: vi.fn(),
  embedding: vi.fn(),
  extension: vi.fn(),
  table: vi.fn(),
  migrate: vi.fn(),
}));
vi.mock('../index-store/store', () => ({
  createPool: mocks.pool,
  ensureVectorExtension: mocks.extension,
  ensureVectorTable: mocks.table,
}));
vi.mock('../index-store/embeddingProvider', () => ({ providedEmbedding: mocks.embedding }));
vi.mock('../index-store/migrate', () => ({ migrate: mocks.migrate }));

function database() {
  let stored: { generation: string; content: string } | undefined;
  let state:
    | {
        active_generation: string;
        artifact_generated_at: Date;
        embed_model: string;
        dimensions: number;
      }
    | undefined;
  const query = vi.fn(async (sql: string, args: unknown[] = []) => {
    if (sql.includes('SELECT d.generation'))
      return { rows: stored ? [stored] : [], rowCount: stored ? 1 : 0 };
    if (sql.includes('SELECT active_generation'))
      return { rows: state ? [state] : [], rowCount: state ? 1 : 0 };
    if (sql.includes('SELECT 1 FROM cognidoc_documentation'))
      return { rows: [], rowCount: stored?.generation === args[1] ? 1 : 0 };
    if (sql.includes('INSERT INTO cognidoc_documentation'))
      stored = { generation: String(args[1]), content: String(args[3]) };
    if (sql.includes('INSERT INTO cognidoc_index_state'))
      state = {
        active_generation: String(args[1]),
        artifact_generated_at: new Date(String(args[2])),
        embed_model: String(args[3]),
        dimensions: Number(args[4]),
      };
    return { rows: [], rowCount: 1 };
  });
  return { query, connect: async () => ({ query, release() {} }), end: vi.fn() };
}

function input(path = 'src/invoice.ts', generatedAt = '2026-12-17T12:00:00.000Z') {
  const purpose = 'Расчёт стоимости счёта и количества товаров';
  const nodes = [
    {
      name: 'calculateInvoice',
      kind: 'function',
      description: 'Умножает price на quantity для счёта',
      relPath: path,
      fromLine: 2,
      toLine: 5,
    },
  ];
  return {
    generatedAt,
    documentation: JSON.stringify({
      project: 'test',
      generatedAt,
      pages: { [path]: { relPath: path, purpose, nodes } },
    }),
    pages: [
      {
        path,
        title: path,
        summary: purpose,
        text: purpose,
        brief: purpose,
        nodes,
        capabilities: [],
        kind: 'page' as const,
      },
    ],
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.pool.mockReturnValue(database());
});

describe('индекс без сервиса эмбеддингов', () => {
  const config = () =>
    loadIndexStoreConfig(
      '.',
      {},
      { database: { url: 'postgres://local/test', projectId: 'isolated', searchMode: 'lexical' } },
    )!;

  it('не строит семантический индекс без явного провайдера даже через программный API', () => {
    expect(() => createDocIndex({ ...config(), searchMode: 'semantic' })).toThrow('rag.embedding');
    expect(mocks.pool).not.toHaveBeenCalled();
  });

  it('готовит обычную схему, публикует документацию и ищет слова/имена/пути без векторов', async () => {
    const index = createDocIndex(config());
    await index.prepare();
    const published = await index.sync(input());
    expect(index.embedding).toBeUndefined();
    expect(published).toMatchObject({ chunks: 0, documents: 2 });
    expect(mocks.migrate).toHaveBeenCalledWith(index.pool);
    expect(mocks.embedding).not.toHaveBeenCalled();
    expect(mocks.extension).not.toHaveBeenCalled();
    expect(mocks.table).not.toHaveBeenCalled();
    for (const question of ['стоимость счёта', 'calculateInvoice', 'src/invoice.ts']) {
      const result = await index.searcher.search(question, 3);
      expect(result.pages[0]?.path).toBe('src/invoice.ts');
      expect(result.generation).toBe(published?.generation);
    }
    const functions = await index.searcher.search('calculateInvoice', 1);
    expect(functions.fragments).toContainEqual(
      expect.objectContaining({ name: 'calculateInvoice', fromLine: 2, toLine: 5 }),
    );
    expect((await index.searcher.search('несуществующийкосмодром', 3)).pages).toEqual([]);
    expect(await index.sync(input())).toBeUndefined();
    const queries = mocks.pool.mock.results[0]!.value.query.mock.calls as [string, unknown[]][];
    const publication = queries.find(([sql]) => sql.includes('INSERT INTO cognidoc_index_state'))!;
    expect(publication[1].slice(3)).toEqual(['cognidoc-lexical-v1', 0]);
    expect(
      queries
        .filter(([sql]) => sql.includes('SELECT d.generation'))
        .every(([, args]) => args[0] === 'isolated'),
    ).toBe(true);
  });

  it('следующее опубликованное поколение сбрасывает кеш поиска', async () => {
    const index = createDocIndex(config());
    await index.sync(input());
    await index.searcher.search('стоимость счёта', 2);
    await index.sync(input('src/new-invoice.ts', '2026-12-17T13:00:00.000Z'));
    expect(
      (await index.searcher.search('стоимость счёта', 2)).pages.map((page) => page.path),
    ).toEqual(['src/new-invoice.ts']);
  });

  it('до публикации сообщает о недоступном корпусе, не обращаясь к модели', async () => {
    const index = createDocIndex(config());
    await expect(index.searcher.search('invoice', 3)).rejects.toThrow(
      'Документация ещё не опубликована',
    );
    expect(mocks.embedding).not.toHaveBeenCalled();
  });

  it('замечает force-публикацию того же поколения другим экземпляром после TTL', async () => {
    const first = createDocIndex({ ...config(), generationTtlMs: 0 });
    const second = createDocIndex(config());
    await first.sync(input());
    await first.searcher.search('стоимость счёта', 2);
    await second.sync({ ...input('src/replaced-invoice.ts'), force: true });
    expect(
      (await first.searcher.search('стоимость счёта', 2)).pages.map((page) => page.path),
    ).toEqual(['src/replaced-invoice.ts']);
  });
});
