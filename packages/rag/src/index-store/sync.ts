import { createHash } from 'node:crypto';
import type { BaseEmbedding } from 'llamaindex';
import type pg from 'pg';
import type { CorpusPage } from '../corpus/types';
import { embeddedNodes, type SplitOptions } from './chunks';
import type { IndexStoreConfig } from './config';
import { toIndexedDocuments } from './documents';
import { info, warn } from './log';

/**
 * Синхронизация индекса поколениями.
 *
 * Атомарность через одну транзакцию вокруг записи невозможна: `PGVectorStore.add`
 * сам открывает `BEGIN`/`COMMIT`, а через пул это вообще разные соединения.
 * Поэтому публикация сделана переключением указателя: новое поколение пишется
 * в отдельную коллекцию, и только после полной записи одной транзакцией
 * меняется активная коллекция в `cognidoc_index_state`. Пока переключения нет,
 * поиск читает прежнее поколение — частично записанное новое не видно.
 *
 * Коллекция включает идентификатор проекта, поэтому проекты не могут увидеть
 * фрагменты друг друга даже при общей таблице.
 */

export type SyncOptions = {
  config: IndexStoreConfig;
  pool: pg.Pool;
  pages: CorpusPage[];
  /** `generatedAt` из документации: по нему решается, нужна ли переиндексация. */
  generatedAt: string;
  splitOptions: SplitOptions;
  /** Модель эмбеддингов передаётся снаружи, чтобы тесты не ходили в сеть. */
  emitter: BaseEmbedding;
};

export type SyncResult = {
  generation: string;
  documents: number;
  chunks: number;
  replaced: string | undefined;
};

/** Имя коллекции поколения: проект плюс отпечаток артефакта. */
export function generationOf(projectId: string, generatedAt: string): string {
  const stamp = generatedAt.replace(/[^0-9A-Za-z]/g, '').slice(0, 14);
  const digest = createHash('sha256').update(generatedAt).digest('hex').slice(0, 8);

  return `${projectId}:${stamp}-${digest}`;
}

export type IndexState = {
  activeGeneration: string;
  artifactGeneratedAt: string | undefined;
  embedModel: string;
  dimensions: number;
};

/** Активное поколение проекта. `undefined` — индекс ещё не публиковался. */
export async function activeState(
  pool: pg.Pool,
  projectId: string,
): Promise<IndexState | undefined> {
  const result = await pool.query<{
    active_generation: string;
    artifact_generated_at: Date | null;
    embed_model: string;
    dimensions: number;
  }>(
    `SELECT active_generation, artifact_generated_at, embed_model, dimensions
       FROM cognidoc_index_state WHERE project_id = $1`,
    [projectId],
  );

  const row = result.rows[0];
  if (!row) return undefined;

  return {
    activeGeneration: row.active_generation,
    artifactGeneratedAt: row.artifact_generated_at?.toISOString(),
    embedModel: row.embed_model,
    dimensions: row.dimensions,
  };
}

/**
 * Блокировка на уровне проекта.
 *
 * Две синхронизации одного проекта одновременно (старт MCP и команда индексации)
 * иначе писали бы в одну коллекцию и переключали указатель наперегонки.
 * Блокировка на соединении снимается автоматически при его закрытии.
 */
async function withProjectLock<T>(
  pool: pg.Pool,
  projectId: string,
  run: () => Promise<T>,
): Promise<T> {
  const client = await pool.connect();

  try {
    await client.query('SELECT pg_advisory_lock(hashtext($1))', [projectId]);

    return await run();
  } finally {
    try {
      await client.query('SELECT pg_advisory_unlock(hashtext($1))', [projectId]);
    } finally {
      client.release();
    }
  }
}

export type SyncDeps = {
  /**
   * Запись векторов в коллекцию. Отделена от кода выше, чтобы тест мог
   * проверить публикацию поколения без настоящего pgvector.
   */
  write(collection: string, nodes: unknown[]): Promise<void>;
  clear(collection: string): Promise<void>;
};

/** Сколько документов уходит в один INSERT: больше — упирается в лимит параметров. */
const WRITE_BATCH = 250;

function batch<T>(items: T[], size: number): T[][] {
  const result: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    result.push(items.slice(index, index + size));
  }

  return result;
}

/** Запись поколения: документы делятся на порции, каждая — один `add`. */
export function batchedWrite(
  add: (nodes: unknown[]) => Promise<void>,
  nodes: unknown[],
): Promise<void> {
  return batch(nodes, WRITE_BATCH).reduce<Promise<void>>(
    (previous, portion) => previous.then(() => add(portion)),
    Promise.resolve(),
  );
}

/**
 * Запись и очистка через адаптер `PGVectorStore`.
 *
 * `add` у адаптера открывает собственную транзакцию, и обернуть её снаружи
 * нельзя — поэтому атомарность держится не транзакцией, а публикацией
 * поколения. `clearCollection` удаляет только текущую коллекцию адаптера:
 * чужие поколения и чужие проекты не затрагиваются.
 */
export function adapterStore(store: {
  add(nodes: never[]): Promise<string[]>;
  clearCollection(): Promise<unknown>;
}): SyncDeps {
  return {
    async write(_collection: string, nodes: unknown[]): Promise<void> {
      await batchedWrite((portion) => store.add(portion as never[]).then(() => undefined), nodes);
    },
    async clear(collection: string): Promise<void> {
      // Коллекция уже выбрана у адаптера; имя передаётся для читаемости вызова.
      void collection;
      await store.clearCollection();
    },
  };
}

/**
 * Публикует новое поколение или подтверждает, что активное уже актуально.
 *
 * Возвращает `undefined`, если переиндексация не нужна: активное поколение
 * собрано из того же артефакта той же моделью.
 */
export async function syncIndex(
  options: SyncOptions,
  deps: SyncDeps,
): Promise<SyncResult | undefined> {
  const { config, pool } = options;
  const generation = generationOf(config.projectId, options.generatedAt);

  return withProjectLock(pool, config.projectId, async () => {
    const current = await activeState(pool, config.projectId);

    if (
      current?.activeGeneration === generation &&
      current.artifactGeneratedAt === options.generatedAt &&
      current.embedModel === config.embedding.model &&
      current.dimensions === config.embedding.dimensions
    ) {
      return undefined;
    }

    const documents = toIndexedDocuments(config.projectId, options.pages);
    if (documents.length === 0) {
      throw new Error('Индекс не синхронизирован: корпус пуст — документация не сгенерирована.');
    }

    const nodes = await embeddedNodes(documents, options.emitter, options.splitOptions);
    const chunks = nodes.length;

    /**
     * Коллекция с тем же именем могла остаться от прерванного прогона: в ней
     * лежат фрагменты, которые никому не принадлежат, и их нужно заменить,
     * иначе после переключения указателя поиск увидит смесь двух версий.
     */
    await deps.clear(generation);
    await deps.write(generation, nodes);

    /**
     * Переключение указателя — единственный момент, когда новое поколение
     * становится видимым. Оно идёт отдельным соединением, потому что на пуле
     * `BEGIN` и `UPDATE` попали бы в разные сессии.
     */
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO cognidoc_index_state
           (project_id, active_generation, artifact_generated_at, embed_model, dimensions, updated_at)
         VALUES ($1, $2, $3, $4, $5, now())
         ON CONFLICT (project_id) DO UPDATE SET
           active_generation = EXCLUDED.active_generation,
           artifact_generated_at = EXCLUDED.artifact_generated_at,
           embed_model = EXCLUDED.embed_model,
           dimensions = EXCLUDED.dimensions,
           updated_at = now()`,
        [
          config.projectId,
          generation,
          options.generatedAt,
          config.embedding.model,
          config.embedding.dimensions,
        ],
      );
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }

    // Уборка старого поколения — после публикации: она не критична, и её сбой
    // не должен отменять уже видимый новый индекс.
    if (current && current.activeGeneration !== generation) {
      try {
        await deps.clear(current.activeGeneration);
      } catch (error) {
        warn(`старое поколение ${current.activeGeneration} не удалено: ${String(error)}`);
      }
    }

    info(`поколение ${generation}: документов ${documents.length}, фрагментов ${chunks}`);

    return {
      generation,
      documents: documents.length,
      chunks,
      replaced: current?.activeGeneration,
    };
  });
}
