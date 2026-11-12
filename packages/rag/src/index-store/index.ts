import type { BaseEmbedding } from 'llamaindex';
import type pg from 'pg';
import type { CorpusPage } from '../corpus/types';
import type { IndexStoreConfig } from './config';
import { info } from './log';
import { migrate } from './migrate';
import { createPageSearcher, needsSync, storeFor, type PageSearcher } from './retriever';
import { createEmbedding, createPool, ensureVectorExtension, ensureVectorTable } from './store';
import { adapterStore, syncIndex, type SyncResult, type SyncDeps } from './sync';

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
  embedding: BaseEmbedding;
  searcher: PageSearcher;
  /** Готовит расширение, таблицу и схему состояния. Идемпотентно. */
  prepare(): Promise<void>;
  /** Публикует новое поколение, если артефакт или модель изменились. */
  sync(pages: CorpusPage[], generatedAt: string): Promise<SyncResult | undefined>;
  close(): Promise<void>;
};

/**
 * Хранилище, привязанное к коллекции.
 *
 * Для каждого обращения создаётся свой экземпляр: адаптер хранит имя коллекции
 * в собственном поле, и общий экземпляр между поколениями означал бы, что
 * запись нового чистит старое. Соединение при этом не своё — пул общий.
 */
function depsFor(pool: pg.Pool, config: IndexStoreConfig, embedding: BaseEmbedding): SyncDeps {
  return {
    async write(collection: string, nodes: unknown[]): Promise<void> {
      await adapterStore(storeFor(pool, config, embedding, collection)).write(collection, nodes);
    },
    async clear(collection: string): Promise<void> {
      await adapterStore(storeFor(pool, config, embedding, collection)).clear(collection);
    },
  };
}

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
  const embedding = options.embedding ?? createEmbedding(config);

  return {
    config,
    pool,
    embedding,
    searcher: createPageSearcher({ pool, config, embedding }),

    async prepare(): Promise<void> {
      await ensureVectorExtension(pool);
      await ensureVectorTable(pool, config.tableName, config.embedding.dimensions);
      await migrate(pool);
    },

    async sync(pages: CorpusPage[], generatedAt: string): Promise<SyncResult | undefined> {
      if (!(await needsSync(pool, config, generatedAt))) return undefined;

      const result = await syncIndex(
        {
          config,
          pool,
          pages,
          generatedAt,
          splitOptions: { chunkSize: config.chunkSize, chunkOverlap: config.chunkOverlap },
          emitter: embedding,
        },
        depsFor(pool, config, embedding),
      );

      if (result) info(`синхронизация завершена: ${result.generation}`);

      return result;
    },

    async close(): Promise<void> {
      await pool.end();
    },
  };
}

export { IndexUnavailableError } from './retriever';
export type { RetrievedFragment, RetrievedPage, SearchOutcome } from './retriever';
export { loadIndexStoreConfig } from './config';
