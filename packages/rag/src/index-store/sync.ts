import { createHash } from 'node:crypto';
import type { BaseEmbedding } from 'llamaindex';
import type pg from 'pg';
import type { CorpusPage } from '../corpus/types';
import { embeddedNodes, type SplitOptions } from './chunks';
import { indexIdentity, type IndexStoreConfig } from './config';
import { hasDocumentation } from './documentation';
import { toIndexedDocuments } from './documents';
import { info } from './log';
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
  deps: SyncDeps,
): Promise<SyncResult | undefined> {
  const { config, pool } = options;
  const generation =
    generationOf(config.projectId, options.generatedAt) +
    (options.nodeGraph ? ':node-graph' : '') +
    (config.searchMode === 'lexical' ? ':lexical' : '');

  return withProjectLock(pool, config.projectId, async () => {
    const current = await activeState(pool, config.projectId);

    // `force` пропускает только проверку «уже актуально». Указатель и уборку
    // старого поколения он не трогает: перезалив идёт штатным путём, и
    // прежнее поколение удаляется так же, как при обычной публикации.
    if (!options.force && isCurrent(current, generation, options)) {
      if (await hasDocumentation(pool, config.projectId, generation)) return undefined;

      // Векторы на месте, документации нет: дописываем только её.
      await publish(options, generation);
      info(`поколение ${generation}: дописана документация`);
      return { generation, documents: 0, chunks: 0, replaced: undefined, documentationOnly: true };
    }

    return publishNewGeneration(options, deps, { generation, current });
  });
}

/** Полная публикация: эмбеддинги, запись коллекции, указатель, уборка старого. */
async function publishNewGeneration(
  options: SyncOptions,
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
  const nodes = await embeddedNodes(documents, options.emitter, options.splitOptions);

  /**
   * Коллекция с тем же именем могла остаться от прерванного прогона: в ней
   * лежат фрагменты, которые никому не принадлежат, и их нужно заменить,
   * иначе после переключения указателя поиск увидит смесь двух версий.
   */
  await deps.clear(generation);
  await deps.write(generation, nodes);
  await publish(options, generation);

  if (current && current.activeGeneration !== generation) {
    await retire(options, deps, current.activeGeneration);
  }

  info(`поколение ${generation}: документов ${documents.length}, фрагментов ${nodes.length}`);
  return {
    generation,
    documents: documents.length,
    chunks: nodes.length,
    replaced: current?.activeGeneration,
  };
}
