import { createHash } from 'node:crypto';
import type { EmbeddingProvider, RagSettings } from '@cognidoc/contracts';
import { resolve } from 'pathe';
import { z } from 'zod';

const LEXICAL_IDENTITY = { model: 'cognidoc-lexical-v1', dimensions: 0 };
const DEFAULT_CHUNK_SIZE = 512;
const DEFAULT_CHUNK_OVERLAP = 64;
const DEFAULT_TOP_K = 24;
const DEFAULT_GENERATION_TTL_MS = 30_000;
/**
 * Сколько ждать свободное соединение из пула по умолчанию.
 *
 * Прежние десять секунд оказывались коротки, когда база занята: ошибка
 * появлялась раньше, чем заканчивался чужой запрос, и выглядела как отказ
 * подключения. Тридцать секунд — заметно больше любого поиска в этом проекте
 * и всё ещё меньше, чем человек готов ждать.
 */
const DEFAULT_CONNECTION_TIMEOUT_MS = 30_000;

export type EmbeddingConfig = {
  model: string;
  dimensions: number;
  provider?: EmbeddingProvider;
};

export type IndexStoreConfig = {
  /** Лексический режим без поставщика эмбеддингов не требует pgvector. */
  searchMode?: 'semantic' | 'lexical';
  projectId: string;
  databaseURL: string;
  embedding: EmbeddingConfig;
  /** Имя таблицы векторов: размерность зашита в имя, см. `tableFor`. */
  tableName: string;
  chunkSize: number;
  chunkOverlap: number;
  /** Сколько фрагментов запрашивать с запасом: страницы собираются из нескольких. */
  topK: number;
  /** Как часто перечитывать активное поколение, чтобы заметить переиндексацию. */
  generationTtlMs: number;
  /**
   * Сколько ждать свободное соединение из пула.
   *
   * Это ожидание очереди, а не сети: `pg-pool` отдаёт ошибку «timeout exceeded
   * when trying to connect» именно отсюда, если все клиенты заняты. Значение
   * вынесено в настройку потому, что при медленной базе или большой
   * параллельности дефолт оказывается коротким, и отказ выглядит как
   * недоступность базы.
   *
   * Необязательное: конфигурация, собранная в тесте или другим потребителем,
   * не обязана знать про таймаут — пул подставит значение по умолчанию.
   */
  connectionTimeoutMs?: number;
};

function read(value: string | undefined): string | undefined {
  const trimmed = value?.trim();

  return trimmed ? trimmed : undefined;
}

/** Лексический индекс не выдаёт отсутствие векторов за модель эмбеддингов. */
export function indexIdentity(config: IndexStoreConfig): { model: string; dimensions: number } {
  return config.searchMode === 'lexical' ? LEXICAL_IDENTITY : config.embedding;
}

function intOf(value: string | undefined, fallback: number, min = 1): number {
  const parsed = z.coerce
    .number()
    .int()
    .min(min)
    .safeParse(value ?? '');

  return parsed.success ? parsed.data : fallback;
}

/**
 * Идентификатор проекта: имя документации не годится, оно может совпасть.
 *
 * Хэш нормализованного абсолютного пути стабилен между запусками на одной
 * машине. Регистр и разделители приводятся к одному виду: на Windows один и
 * тот же каталог приходит и как `C:\...`, и как `c:/...`.
 */
export function projectIdOf(projectDir: string, explicit?: string): string {
  const custom = read(explicit);
  if (custom) return custom;

  const normalised = resolve(projectDir).split('\\').join('/').toLowerCase();

  return createHash('sha256').update(normalised).digest('hex').slice(0, 16);
}

/** Размерность в имени таблицы: смена модели не должна дописывать в старую. */
export function tableFor(dimensions: number): string {
  return `cognidoc_embeddings_${dimensions}`;
}

/** Отсутствие базы выключает индекс. Векторный поиск требует явного провайдера. */
export const embeddingRequired =
  'Для семантического поиска задайте rag.embedding в cognidoc.config.* или выберите rag.database.searchMode = "lexical".';

export function loadIndexStoreConfig(
  projectDir: string,
  env: NodeJS.ProcessEnv = process.env,
  settings: RagSettings = {},
): IndexStoreConfig | undefined {
  const database = settings.database ?? {};
  const databaseURL = database.url ?? read(env['COGNIDOC_DATABASE_URL']);
  if (!databaseURL) return undefined;

  const searchMode = database.searchMode ?? (settings.embedding ? 'semantic' : 'lexical');
  const provider = searchMode === 'semantic' ? settings.embedding : undefined;
  if (searchMode === 'semantic' && !provider) throw new Error(embeddingRequired);
  const embedding = provider
    ? { model: provider.model, dimensions: provider.dimensions, provider }
    : { ...LEXICAL_IDENTITY };

  return {
    projectId: projectIdOf(projectDir, database.projectId ?? env['COGNIDOC_PROJECT_ID']),
    databaseURL,
    searchMode,
    embedding,
    tableName: tableFor(embedding.dimensions),
    chunkSize: database.chunkSize ?? intOf(env['COGNIDOC_CHUNK_SIZE'], DEFAULT_CHUNK_SIZE),
    chunkOverlap:
      database.chunkOverlap ?? intOf(env['COGNIDOC_CHUNK_OVERLAP'], DEFAULT_CHUNK_OVERLAP, 0),
    topK: database.topK ?? intOf(env['COGNIDOC_TOP_K'], DEFAULT_TOP_K),
    generationTtlMs:
      database.generationTtlMs ??
      intOf(env['COGNIDOC_GENERATION_TTL_MS'], DEFAULT_GENERATION_TTL_MS, 0),
    connectionTimeoutMs:
      database.connectionTimeoutMs ??
      intOf(env['COGNIDOC_DB_TIMEOUT_MS'], DEFAULT_CONNECTION_TIMEOUT_MS),
  };
}
