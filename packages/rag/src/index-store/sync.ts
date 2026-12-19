import { createHash } from 'node:crypto';
import type { PublicationProgress } from '@cognidoc/contracts';
import type { BaseEmbedding } from 'llamaindex';
import type pg from 'pg';
import type { CorpusPage } from '../corpus/types';
import { splitDocuments, writeEmbeddings, type SplitOptions } from './chunks';
import { indexIdentity, type IndexStoreConfig } from './config';
import { hasDocumentation } from './documentation';
import { toIndexedDocuments } from './documents';
import { info } from './log';
import { withProjectLock } from './projectLock';
import { publish, retire, retireLexical } from './publish';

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
  progress?: PublicationProgress;
  nodeGraph?: true;
  config: IndexStoreConfig;
  pool: pg.Pool;
  pages: CorpusPage[];
  /** `generatedAt` из документации: по нему решается, нужна ли переиндексация. */
  generatedAt: string;
  /**
   * Полная документация, JSON-текст. Публикуется вместе с векторами того же
   * поколения: фрагменты нужны поиску, а документация — всем остальным.
   */
  documentation: string;
  splitOptions: SplitOptions;
  /** Модель эмбеддингов передаётся снаружи, чтобы тесты не ходили в сеть. */
  emitter?: BaseEmbedding;
  /**
   * Переиндексировать принудительно, даже если это поколение уже опубликовано.
   *
   * Нужно для импорта того же `generatedAt` после чистки базы: без флага
   * `sync` считает поколение актуальным и возвращает `undefined`.
   */
  force?: boolean;
};

export type SyncResult = {
  generation: string;
  documents: number;
  chunks: number;
  replaced: string | undefined;
  /**
   * Векторы уже были актуальны, дописана только документация. Так поколение,
   * опубликованное до появления таблицы документации, дополняется без
   * повторных эмбеддингов.
   */
  documentationOnly?: boolean;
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
  pool: pg.Pool | pg.PoolClient,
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

/** Клиент принадлежит сессии, получившей блокировку проекта. */
export type LockedSync = Omit<SyncOptions, 'pool'> & { client: pg.PoolClient };

export type SyncDeps = {
  /**
   * Запись векторов в коллекцию. Отделена от кода выше, чтобы тест мог
   * проверить публикацию поколения без настоящего pgvector.
   */
  write(collection: string, nodes: unknown[]): Promise<void>;
  clear(collection: string): Promise<void>;
};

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
      await store.add(nodes as never[]);
    },
    async clear(collection: string): Promise<void> {
      // Коллекция уже выбрана у адаптера; имя передаётся для читаемости вызова.
      void collection;
      await store.clearCollection();
    },
  };
}

/** Активное поколение собрано из того же артефакта той же моделью. */
function isCurrent(current: IndexState | undefined, generation: string, options: SyncOptions) {
  const embedding = indexIdentity(options.config);

  return (
    current?.activeGeneration === generation &&
    current.artifactGeneratedAt === options.generatedAt &&
    current.embedModel === embedding.model &&
    current.dimensions === embedding.dimensions
  );
}

/**
 * Публикует новое поколение или подтверждает, что активное уже актуально.
 *
 * Возвращает `undefined`, если делать нечего: векторы и документация
 * активного поколения собраны из того же артефакта той же моделью.
 */
export async function syncIndex(
  options: SyncOptions,
  deps: SyncDeps | ((client: pg.PoolClient) => SyncDeps),
): Promise<SyncResult | undefined> {
  const { config, pool, progress } = options;
  const base =
    generationOf(config.projectId, options.generatedAt) +
    (options.nodeGraph ? ':node-graph' : '') +
    (config.searchMode === 'lexical' ? ':lexical' : '');

  progress?.({
    stage: 'lock',
    done: 0,
    total: 0,
    message: 'Ожидаю доступ к публикации проекта в PostgreSQL.',
  });
  return withProjectLock(pool, config.projectId, config.connectionTimeoutMs, async (client) => {
    progress?.({
      stage: 'check',
      done: 0,
      total: 0,
      message: 'Блокировка получена, проверяю поколение индекса.',
    });
    const current = await activeState(client, config.projectId);
    const locked = { ...options, client };
    // При --force и смене модели нельзя очищать видимую коллекцию. Повтор той же
    // версии чередует две коллекции, обычная синхронизация узнаёт обе.
    const alternate = base + ':rebuild';
    const generation = current?.activeGeneration === alternate ? alternate : base;

    // `force` пропускает только проверку «уже актуально». Указатель и уборку
    // старого поколения он не трогает: перезалив идёт штатным путём, и
    // прежнее поколение удаляется так же, как при обычной публикации.
    if (!options.force && isCurrent(current, generation, options)) {
      if (await hasDocumentation(client, config.projectId, generation)) return undefined;

      // Векторы на месте, документации нет: дописываем только её.
      await publish(locked, generation);
      info(`поколение ${generation}: дописана документация`);
      return { generation, documents: 0, chunks: 0, replaced: undefined, documentationOnly: true };
    }

    const rebuild = config.searchMode !== 'lexical' && current?.activeGeneration === base;
    return publishNewGeneration(locked, typeof deps === 'function' ? deps(client) : deps, {
      generation: rebuild ? alternate : base,
      current,
    });
  });
}

/** Полная публикация: эмбеддинги, запись коллекции, указатель, уборка старого. */
async function publishNewGeneration(
  options: LockedSync,
  deps: SyncDeps,
  target: { generation: string; current: IndexState | undefined },
): Promise<SyncResult> {
  const { generation, current } = target;
  const documents = toIndexedDocuments(options.config.projectId, options.pages);
  if (documents.length === 0) {
    throw new Error('Индекс не синхронизирован: корпус пуст — документация не сгенерирована.');
  }

  if (options.config.searchMode === 'lexical') {
    await publish(options, generation);
    if (current?.embedModel === 'cognidoc-lexical-v1' && current.activeGeneration !== generation)
      await retireLexical(options, current.activeGeneration);
    // Векторные коллекции прежнего режима не трогаем: их модель/таблица могут
    // отличаться. Их наличие не мешает лексическому поиску по документации.
    info(`поколение ${generation}: документов ${documents.length}, поиск без эмбеддингов`);
    return {
      generation,
      documents: documents.length,
      chunks: 0,
      replaced: current?.activeGeneration,
    };
  }
  if (!options.emitter) throw new Error('Семантическому индексу нужен провайдер эмбеддингов.');
  const chunks = await splitDocuments(documents, options.splitOptions, options.progress);
  if (!chunks.length) throw new Error('В документации нет фрагментов для индексации.');

  /**
   * Коллекция с тем же именем могла остаться от прерванного прогона: в ней
   * лежат фрагменты, которые никому не принадлежат, и их нужно заменить,
   * иначе после переключения указателя поиск увидит смесь двух версий.
   */
  options.progress?.({
    stage: 'prepare',
    done: 0,
    total: 0,
    message: 'Подготавливаю коллекцию нового поколения.',
  });
  await deps.clear(generation);
  await writeEmbeddings(
    chunks,
    options.emitter,
    generation,
    (nodes) => deps.write(generation, nodes),
    options.progress,
  );
  await publish(options, generation);

  if (current && current.activeGeneration !== generation) {
    await retire(options, deps, current.activeGeneration);
  }

  info(`поколение ${generation}: документов ${documents.length}, фрагментов ${chunks.length}`);
  return {
    generation,
    documents: documents.length,
    chunks: chunks.length,
    replaced: current?.activeGeneration,
  };
}
