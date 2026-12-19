import type { PublicationProgress } from '@cognidoc/contracts';
import type { BaseEmbedding } from 'llamaindex';
import type pg from 'pg';
import type { CorpusPage } from '../corpus/types';
import type { IndexStoreConfig } from './config';
import { activeRevision, readActiveDocumentation, type StoredDocumentation } from './documentation';
import { providedEmbedding } from './embeddingProvider';
import { createLexicalSearcher } from './lexical';
import { info } from './log';
import { migrate } from './migrate';
import { createPageSearcher, storeFor, type PageSearcher } from './retriever';
import { createEmbedding, createPool, ensureVectorExtension, ensureVectorTable } from './store';
import { activeState, adapterStore, syncIndex, type SyncResult, type SyncDeps } from './sync';

/**
 * Индекс документации в PostgreSQL: одна точка создания и закрытия.
 *
 * Пул, модель эмбеддингов и поиск создаются один раз на процесс. Соединение в
 * каждом обработчике стоило бы рукопожатия на каждый вопрос, а `VectorStoreIndex`
 * держит в памяти хранилище документации и пересоздавался бы почти впустую.
 *
 * Синхронизация — отдельный шаг, а не побочный эффект поиска: она ходит в
 * модель эмбеддингов и может занять минуты. Вызывающий решает, когда её
 * запускать — при старте сервера или командой индексации.
 */

export type DocIndex = {
  config: IndexStoreConfig;
  pool: pg.Pool;
  embedding?: BaseEmbedding;
  searcher: PageSearcher;
  /** Готовит расширение, таблицу и схему состояния. Идемпотентно. */
  prepare(): Promise<void>;
  /**
   * Публикует документацию и её векторы новым поколением, если артефакт или
   * модель изменились. Документация уходит целиком: из неё же строятся
   * фрагменты, и вместе они становятся видимы одной транзакцией.
   */
  sync(input: SyncInput): Promise<SyncResult | undefined>;
  /** Документация активного поколения; `undefined` — ещё не публиковалась. */
  documentation(): Promise<StoredDocumentation | undefined>;
  /** Версия публикации без передачи всего документа. */
  documentationRevision?(): Promise<string | undefined>;
  /**
   * Имя активного поколения — дешёвая проверка «не сменилась ли версия»,
   * чтобы не перекачивать документацию целиком ради сравнения.
   */
  generation(): Promise<string | undefined>;
  close(): Promise<void>;
};

/**
 * Хранилище, привязанное к коллекции.
 *
 * Адаптер хранит имя коллекции в собственном поле. Порции одного поколения
 * используют общий адаптер, а для удаления прежней коллекции создаётся другой.
 * Обе операции используют соединение с блокировкой проекта.
 */
function depsFor(
  client: pg.PoolClient,
  config: IndexStoreConfig,
  embedding: BaseEmbedding,
): SyncDeps {
  const adapters = new Map<string, SyncDeps>();
  function forCollection(collection: string) {
    const existing = adapters.get(collection);
    if (existing) return existing;
    const adapter = adapterStore(storeFor(client, config, embedding, collection));
    adapters.set(collection, adapter);
    return adapter;
  }
  return {
    async write(collection: string, nodes: unknown[]): Promise<void> {
      await forCollection(collection).write(collection, nodes);
    },
    async clear(collection: string): Promise<void> {
      await forCollection(collection).clear(collection);
    },
  };
}

/** Что публикуется: страницы корпуса для векторов и документация целиком. */
export type SyncInput = {
  progress?: PublicationProgress;
  nodeGraph?: true;
  documentation: string;
  generatedAt: string;
  pages: CorpusPage[];
  force?: boolean;
};

export type DocIndexOptions = {
  /**
   * Модель эмбеддингов. Подменяется в тестах: настоящая ходит в сеть, а
   * проверяется порядок публикации и разрешение результатов, не качество
   * сходства.
   */
  embedding?: BaseEmbedding;
};

export function createDocIndex(config: IndexStoreConfig, options: DocIndexOptions = {}): DocIndex {
  const pool = createPool(config);
  // Свой поставщик из конфига важнее OpenAI по умолчанию, а готовый адаптер
  // из тестов важнее обоих: он подставлен вызывающим явно.
  const embedding =
    config.searchMode === 'lexical'
      ? undefined
      : (options.embedding ??
        providedEmbedding(config.embedding.provider) ??
        createEmbedding(config));
  const searcher = embedding
    ? createPageSearcher({ pool, config, embedding })
    : createLexicalSearcher(pool, config);

  return {
    config,
    pool,
    embedding,
    searcher,

    async prepare(): Promise<void> {
      if (embedding) {
        await ensureVectorExtension(pool);
        await ensureVectorTable(pool, config.tableName, config.embedding.dimensions);
      }
      await migrate(pool);
    },

    async sync(input: SyncInput): Promise<SyncResult | undefined> {
      const result = await syncIndex(
        {
          config,
          pool,
          ...input,
          splitOptions: { chunkSize: config.chunkSize, chunkOverlap: config.chunkOverlap },
          emitter: embedding,
        },
        embedding
          ? (client) => depsFor(client, config, embedding)
          : {
              async write() {
                throw new Error('Лексический индекс не записывает векторы.');
              },
              async clear() {
                throw new Error('Лексический индекс не удаляет векторы.');
              },
            },
      );

      if (result) info(`синхронизация завершена: ${result.generation}`);
      if (result) searcher.invalidate();

      return result;
    },

    documentation(): Promise<StoredDocumentation | undefined> {
      return readActiveDocumentation(pool, config.projectId);
    },

    documentationRevision(): Promise<string | undefined> {
      return activeRevision(pool, config.projectId);
    },

    async generation(): Promise<string | undefined> {
      return (await activeState(pool, config.projectId))?.activeGeneration;
    },

    async close(): Promise<void> {
      await pool.end();
    },
  };
}

export { IndexUnavailableError } from './retriever';
export type { StoredDocumentation } from './documentation';
export type { RetrievedFragment, RetrievedPage, SearchOutcome } from './retriever';
export { loadIndexStoreConfig } from './config';
