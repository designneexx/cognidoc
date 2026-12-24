import { PGVectorStore } from '@llamaindex/postgres';
import { MetadataMode, Settings, VectorStoreIndex } from 'llamaindex';
import type { BaseEmbedding } from 'llamaindex';
import type pg from 'pg';
import type { CorpusKind } from '../corpus/types';
import type { IndexStoreConfig } from './config';
import { activeState } from './sync';

/**
 * Семантический поиск по документации.
 *
 * Возвращает не фрагменты как таковые, а страницы корпуса: вопрос задаётся про
 * часть системы или возможность, а не про абзац. Страница собирается по `path`
 * из метаданных фрагмента, оценкой служит лучшее совпадение среди её
 * фрагментов — иначе длинное описание проигрывало бы короткому при равной
 * релевантности.
 *
 * Связи здесь не выводятся и не могут: близость векторов не говорит, что одна
 * часть вызывает другую. Связи живут в документации, и их добирает тот, кто
 * вызвал поиск.
 */

/** Фрагмент выдачи со всем, что о нём известно из метаданных. */
export type RetrievedFragment = {
  projectId?: string;
  /** Страница корпуса, к которой относится фрагмент. */
  path: string;
  kind: CorpusKind;
  score: number;
  text: string;
  title?: string;
  capabilities?: string[];
  /** Есть только у сущностей. */
  name?: string;
  nodeKind?: string;
  nodeId?: string;
  relPath?: string;
  fromLine?: number;
  toLine?: number;
};

export type RetrievedPage = Pick<RetrievedFragment, 'path' | 'kind' | 'score' | 'projectId'>;

export type SearchOutcome = {
  pages: RetrievedPage[];
  fragments: RetrievedFragment[];
  /** Какое поколение отвечало: видно, если поиск шёл по устаревшей копии. */
  generation: string;
};

/** База не настроена или индекс ещё не публиковался. */
export class IndexUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IndexUnavailableError';
  }
}

/**
 * Хранилище векторов поверх готового пула.
 *
 * Пул передаётся как клиент, а не `clientConfig`: адаптер в этом случае не
 * создаёт своё соединение и не выполняет `CREATE EXTENSION` (прав на него
 * может не быть). Побочный эффект ветки — адаптер добавляет слушатель на
 * каждое обращение, поэтому потолок слушателей пула поднимается: иначе после
 * десятка запросов в stderr идёт предупреждение на каждый.
 */
export function vectorStore(
  pool: pg.Pool | pg.PoolClient,
  config: IndexStoreConfig,
  embedding: BaseEmbedding,
): PGVectorStore {
  if ('totalCount' in pool && typeof pool.setMaxListeners === 'function') pool.setMaxListeners(0);

  return new PGVectorStore({
    client: pool,
    shouldConnect: false,
    schemaName: 'public',
    tableName: config.tableName,
    dimensions: config.embedding.dimensions,
    embedModel: embedding,
    // Схему готовит миграция: адаптер создал бы таблицу без проверки размерности.
    performSetup: false,
  } as never);
}

/** Хранилище, уже привязанное к коллекции поколения. */
export function storeFor(
  pool: pg.Pool | pg.PoolClient,
  config: IndexStoreConfig,
  embedding: BaseEmbedding,
  collection: string,
): PGVectorStore {
  const store = vectorStore(pool, config, embedding);
  store.setCollection(collection);

  return store;
}

/**
 * Сколько фрагментов запрашивать.
 *
 * Запас нужен потому, что одна страница даёт несколько фрагментов, а сущности
 * и обзоры конкурируют с ними за место в выдаче. Слишком большой запас стоит
 * времени на сортировке, слишком малый теряет страницы целиком.
 */
export function topKFor(limit: number): number {
  return Math.max(limit * 4, 12);
}

/**
 * Фрагменты → страницы: лучшая оценка на страницу, порядок по убыванию.
 *
 * Оценка лучшего фрагмента, а не сумма: сумма делала бы крупную страницу
 * сильнее любого точного попадания просто потому, что у неё больше фрагментов.
 */
export function pagesOfHits(fragments: RetrievedFragment[], limit: number): RetrievedPage[] {
  const best = new Map<string, RetrievedPage>();

  for (const fragment of fragments) {
    const key = JSON.stringify([fragment.projectId, fragment.path]);
    const existing = best.get(key);
    if (!existing || existing.score < fragment.score) {
      best.set(key, {
        ...(fragment.projectId ? { projectId: fragment.projectId } : {}),
        path: fragment.path,
        kind: fragment.kind,
        score: fragment.score,
      });
    }
  }

  return [...best.values()].sort((left, right) => right.score - left.score).slice(0, limit);
}

function kindOf(value: unknown): CorpusKind {
  return value === 'overview' || value === 'category' ? value : 'page';
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/**
 * Узел выдачи → фрагмент.
 *
 * `path` обязателен: фрагмент без него не связать со страницей корпуса, и
 * отдавать его как самостоятельный результат значит показать модели текст,
 * который она не сможет проверить.
 */
function fragmentOf(node: {
  node: { metadata: unknown; getContent(mode: MetadataMode): string };
  score?: number;
}): RetrievedFragment | undefined {
  const metadata = node.node.metadata as Record<string, unknown>;
  const path = str(metadata['path']);
  if (!path) return undefined;

  const capabilities = Array.isArray(metadata['capabilities'])
    ? metadata['capabilities'].filter((item): item is string => typeof item === 'string')
    : [];

  const name = str(metadata['name']);
  const nodeKind = str(metadata['nodeKind']);
  const nodeId = str(metadata['nodeId']);
  const relPath = str(metadata['relPath']);
  const title = str(metadata['title']);
  const projectId = str(metadata['projectId']);
  const fromLine = num(metadata['fromLine']);
  const toLine = num(metadata['toLine']);

  return {
    path,
    kind: kindOf(metadata['kind']),
    ...(projectId ? { projectId } : {}),
    score: node.score ?? 0,
    text: node.node.getContent(MetadataMode.NONE),
    ...(title ? { title } : {}),
    ...(capabilities.length > 0 ? { capabilities } : {}),
    ...(name ? { name } : {}),
    ...(nodeKind ? { nodeKind } : {}),
    ...(nodeId ? { nodeId } : {}),
    ...(relPath ? { relPath } : {}),
    ...(fromLine !== undefined ? { fromLine } : {}),
    ...(toLine !== undefined ? { toLine } : {}),
  };
}

type GenerationSearcher = (query: string) => Promise<RetrievedFragment[]>;

/**
 * Индекс на поколение.
 *
 * Строится один раз и переиспользуется: `asRetriever` каждый раз создавал бы
 * хранилище документации заново. Модель эмбеддингов передаётся через
 * `Settings.withEmbedModel` — без этого конструктор индекса требует глобальный
 * `Settings.embedModel`, а глобальное состояние здесь нежелательно: в одном
 * процессе живут и синхронизация, и сервер.
 */
function searcherFor(
  store: PGVectorStore,
  embedding: BaseEmbedding,
  topK: number,
): GenerationSearcher {
  let index: Promise<VectorStoreIndex> | undefined;

  return async (query: string) => {
    index ??= Settings.withEmbedModel(embedding, () =>
      VectorStoreIndex.fromVectorStore(store),
    ) as Promise<VectorStoreIndex>;

    const nodes = await (await index).asRetriever({ similarityTopK: topK }).retrieve(query);

    return nodes.flatMap((node) => fragmentOf(node) ?? []);
  };
}

export type PageSearcher = {
  search(query: string, limit: number): Promise<SearchOutcome>;
  /**
   * Забыть активное поколение.
   *
   * Нужно после синхронизации: иначе процесс, который сам опубликовал новое
   * поколение, ещё TTL отвечал бы по удалённому старому.
   */
  invalidate(): void;
};

/** Сколько поколений держать в памяти: старые указывают на уже удалённые данные. */
const MAX_CACHED_GENERATIONS = 2;

/** Поиск по активному поколению с перечитыванием указателя по TTL. */
export function createPageSearcher(params: {
  pool: pg.Pool;
  config: IndexStoreConfig;
  embedding: BaseEmbedding;
}): PageSearcher {
  const searchers = new Map<string, GenerationSearcher>();
  let cached: { generation: string; checkedAt: number } | undefined;

  async function activeGeneration(): Promise<string> {
    const now = Date.now();

    if (cached && now - cached.checkedAt < params.config.generationTtlMs) return cached.generation;

    const state = await activeState(params.pool, params.config.projectId);
    if (!state) {
      throw new IndexUnavailableError(
        'Индекс ещё не построен: выполни `npm run index --workspace @cognidoc/rag`.',
      );
    }

    cached = { generation: state.activeGeneration, checkedAt: now };

    return state.activeGeneration;
  }

  function searcher(generation: string): GenerationSearcher {
    const known = searchers.get(generation);
    if (known) return known;

    const store = vectorStore(params.pool, params.config, params.embedding);
    store.setCollection(generation);

    const created = searcherFor(store, params.embedding, topKFor(8));

    if (searchers.size >= MAX_CACHED_GENERATIONS) {
      const oldest = searchers.keys().next();
      if (!oldest.done) searchers.delete(oldest.value);
    }
    searchers.set(generation, created);

    return created;
  }

  return {
    async search(query: string, limit: number): Promise<SearchOutcome> {
      const generation = await activeGeneration();
      const fragments = (await searcher(generation)(query)).map((item) => {
        if (item.projectId && item.projectId !== params.config.projectId)
          throw new Error('Чужой проект в результатах поиска');
        return { ...item, projectId: params.config.projectId };
      });

      return { pages: pagesOfHits(fragments, limit), fragments, generation };
    },

    invalidate(): void {
      cached = undefined;
    },
  };
}
