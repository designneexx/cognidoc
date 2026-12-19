import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CorpusPage } from '../corpus/types';
import { createDocIndex, type DocIndex } from '../index-store';
import { loadIndexStoreConfig, type IndexStoreConfig } from '../index-store/config';
import { withProjectLock } from '../index-store/projectLock';
import { generationOf } from '../index-store/sync';

/**
 * Проверки на настоящей базе.
 *
 * Локально PostgreSQL может отсутствовать — тогда весь набор пропускается, а
 * не падает: тест, который нельзя запустить, не должен выглядеть как сломанный
 * код. Запуск: `COGNIDOC_DATABASE_URL=postgres://... npm test`.
 *
 * Модель эмбеддингов здесь не нужна: синхронизация проверяется на векторах
 * фиксированной длины. Это возможно, потому что запись идёт в обход сети —
 * `syncIndex` принимает готовые узлы, а не ходит в OpenAI сам.
 */

const databaseURL = process.env['COGNIDOC_DATABASE_URL'];
const suite = databaseURL ? describe : describe.skip;

const PROJECT = `cognidoc-test-${Date.now()}`;

/** Модель-заглушка: детерминированный вектор нужной длины. */
function fakeEmbedding(dimensions: number) {
  return {
    async getTextEmbeddingsBatch(texts: string[]) {
      return texts.map((text) => {
        const vector = new Array<number>(dimensions).fill(0);
        // Первая координата зависит от текста: одинаковые векторы сделали бы
        // проверку поиска бессмысленной, все страницы были бы равноудалены.
        vector[0] = (text.length % 97) / 97;
        vector[1] = text.includes('провер') ? 1 : 0;

        return vector;
      });
    },
    async getTextEmbedding(text: string) {
      return (await this.getTextEmbeddingsBatch([text]))[0] as number[];
    },
    /**
     * Вектор запроса считается так же, как вектор текста: ретривер берёт его
     * именно отсюда, и `null` здесь означал бы «искать нечем» — поиск вернул бы
     * пустую выдачу, не показав ошибки.
     */
    async getQueryEmbedding(message: { type: string; text?: string } | string) {
      const text = typeof message === 'string' ? message : (message.text ?? '');

      return text ? this.getTextEmbedding(text) : null;
    },
    embedBatchSize: 8,
  };
}

function pages(): CorpusPage[] {
  return [
    {
      path: 'src/critic.ts',
      title: 'Критик',
      summary: 'проверяет утверждения',
      text: 'проверка доказательств и утверждений модели',
      brief: '',
      nodes: [
        {
          name: 'checkEvidence',
          kind: 'функция',
          description: 'проверяет доказательства',
          relPath: 'src/critic.ts',
          fromLine: 10,
          toLine: 20,
        },
      ],
      capabilities: ['Проверка'],
      kind: 'page',
    },
    {
      path: 'src/cache.ts',
      title: 'Кэш',
      summary: 'хранит ответы',
      text: 'кэш ответов модели',
      brief: '',
      nodes: [],
      capabilities: ['Кэш'],
      kind: 'page',
    },
  ];
}

/** Конфигурация из окружения, но со своим проектом и малой размерностью. */
function config(dimensions = 8): IndexStoreConfig {
  const base = loadIndexStoreConfig('.', { ...process.env, COGNIDOC_DATABASE_URL: databaseURL });
  if (!base) throw new Error('COGNIDOC_DATABASE_URL исчез');

  return {
    ...base,
    projectId: PROJECT,
    // Отдельная таблица: тест не должен писаться в рабочую.
    tableName: `cognidoc_test_${dimensions}`,
    embedding: { ...base.embedding, dimensions },
    chunkSize: 60,
    chunkOverlap: 8,
  };
}

/**
 * Публикуемая документация. Ключи намеренно не по алфавиту: порядок страниц
 * виден читателю, и база обязана вернуть его как был, а не пересортировать.
 */
function input(generatedAt: string) {
  const documentation = JSON.stringify({
    project: 'Проба',
    generatedAt,
    pages: {
      'src/zeta.ts': { relPath: 'src/zeta.ts' },
      'src/alpha.ts': { relPath: 'src/alpha.ts' },
    },
  });

  return { documentation, generatedAt, pages: pages() };
}

suite('индекс в PostgreSQL', () => {
  let index: DocIndex;
  let prepared: IndexStoreConfig;

  beforeAll(async () => {
    prepared = config(8);
    index = createDocIndex(prepared, { embedding: fakeEmbedding(8) as never });
    await index.prepare();
  });

  afterAll(async () => {
    if (!databaseURL) return;

    const pool = new pg.Pool({ connectionString: databaseURL });
    try {
      await pool.query('DELETE FROM cognidoc_index_state WHERE project_id = $1', [PROJECT]);
      await pool.query('DELETE FROM cognidoc_documentation WHERE project_id = $1', [PROJECT]);
      await pool.query(`DROP TABLE IF EXISTS ${prepared.tableName}`);
    } finally {
      await pool.end();
    }
    await index.close();
  });

  it('применяет миграции повторно без ошибок', async () => {
    await expect(index.prepare()).resolves.toBeUndefined();
  });

  it('прекращает ожидание занятого проекта и после освобождения снова может публиковать', async () => {
    const holder = await index.pool.connect();
    try {
      await holder.query('SELECT pg_advisory_lock(hashtext($1))', [PROJECT]);
      await expect(
        withProjectLock(index.pool, PROJECT, 150, async () => 'unexpected'),
      ).rejects.toThrow(/Проект занят.*150 мс/);
    } finally {
      holder.release(true);
    }
    await expect(withProjectLock(index.pool, PROJECT, 1500, async () => 'ok')).resolves.toBe('ok');
  });

  it('пишет поколение и находит по нему страницу', async () => {
    const synced = await index.sync(input('2026-11-12T05:32:16.794Z'));

    expect(synced?.chunks).toBeGreaterThan(0);

    const found = await index.searcher.search('проверка доказательств', 3);

    expect(found.generation).toBe(generationOf(PROJECT, '2026-11-12T05:32:16.794Z'));
    expect(found.pages.map((page) => page.path)).toContain('src/critic.ts');
  });

  it('возвращает опубликованную документацию текстом без изменений', async () => {
    const stored = await index.documentation();

    expect(stored?.generation).toBe(generationOf(PROJECT, '2026-11-12T05:32:16.794Z'));
    expect(stored?.content).toBe(input('2026-11-12T05:32:16.794Z').documentation);
  });

  it('повторная синхронизация того же артефакта ничего не переписывает', async () => {
    const again = await index.sync(input('2026-11-12T05:32:16.794Z'));

    expect(again).toBeUndefined();
  });

  it('новый артефакт заменяет поколение, старое удаляется', async () => {
    const first = generationOf(PROJECT, '2026-11-12T05:32:16.794Z');
    const result = await index.sync(input('2026-11-13T00:00:00.000Z'));

    expect(result?.replaced).toBe(first);

    const pool = new pg.Pool({ connectionString: databaseURL });
    try {
      const left = await pool.query(
        `SELECT count(*)::int AS n FROM ${prepared.tableName} WHERE collection = $1`,
        [first],
      );

      expect(left.rows[0]?.n).toBe(0);

      const docs = await pool.query(
        'SELECT generation FROM cognidoc_documentation WHERE project_id = $1',
        [PROJECT],
      );
      expect(docs.rows.map((row) => row.generation)).toEqual([result?.generation]);
    } finally {
      await pool.end();
    }
  });
});
