import { createHash } from 'node:crypto';
import type { EmbeddingProvider, RagSettings } from '@cognidoc/contracts';
import { resolve } from 'pathe';
import { z } from 'zod';

/**
 * Настройки индекса в PostgreSQL.
 *
 * В репозитории не было ни переменной подключения, ни соглашения по миграциям:
 * существовали только `COGNIDOC_*` для плагина, и здесь вводится та же
 * приставка — `COGNIDOC_DATABASE_URL`. Секреты (URL с паролем и ключ) в лог
 * не попадают: наружу отдаётся только описание ошибки.
 */

/** Модель по умолчанию: дешевле большой и достаточна для поиска по описаниям. */
const DEFAULT_EMBED_MODEL = 'text-embedding-3-small';
const DEFAULT_EMBED_DIMENSIONS = 1536;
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
  /** Ключ OpenAI. Пуст, когда векторы считает свой провайдер. */
  apiKey: string;
  /** Адрес, совместимый с OpenAI. Не задан — SDK берёт свой. */
  baseURL: string | undefined;
  /**
   * Свой поставщик векторов вместо OpenAI.
   *
   * Живёт здесь, а не в настройках индекса, потому что дальше не расходится:
   * `createDocIndex` создаёт эмбеддинг ровно из этого поля, и второй путь
   * подключения провайдера означал бы, что один из них разойдётся.
   */
  provider?: EmbeddingProvider;
};

export type IndexStoreConfig = {
  /** По умолчанию semantic; lexical не требует эмбеддингов и pgvector. */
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
  return config.searchMode === 'lexical'
    ? { model: 'cognidoc-lexical-v1', dimensions: 0 }
    : config.embedding;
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

/**
 * Читает конфигурацию. `undefined` — база не настроена: вызывающий решает,
 * откатиться на лексический поиск или сказать об этом явно.
 *
 * Значения из конфига проекта (`settings.database`, `settings.embedding`)
 * важнее окружения: они описывают этот проект, а не машину. Ключ из конфига
 * не берётся вовсе — секреты остаются в `.env`.
 */
export function loadIndexStoreConfig(
  projectDir: string,
  env: NodeJS.ProcessEnv = process.env,
  settings: RagSettings = {},
): IndexStoreConfig | undefined {
  const database = settings.database ?? {};
  const databaseURL = database.url ?? read(env['COGNIDOC_DATABASE_URL']);
  if (!databaseURL) return undefined;

  const provider = settings.embedding;
  const searchMode = database.searchMode ?? 'semantic';
  const dimensions =
    provider?.dimensions ?? intOf(env['COGNIDOC_EMBED_DIMENSIONS'], DEFAULT_EMBED_DIMENSIONS);
  const apiKey = read(env['OPEN_AI_API_KEY']) ?? read(env['OPENAI_API_KEY']) ?? '';

  /**
   * Ключ здесь обязателен, и молчание было бы хуже отказа: без него sync
   * падал бы на первом же фрагменте, уже записав часть поколения. Свой
   * провайдер ключа не требует — он ходит от своего.
   */
  if (searchMode !== 'lexical' && !apiKey && !provider) {
    throw new Error(
      'Индекс в PostgreSQL настроен, но нет ключа модели эмбеддингов: задай OPEN_AI_API_KEY ' +
        'или укажи своего поставщика в cognidoc.config.* (rag.embedding).',
    );
  }

  return {
    projectId: projectIdOf(projectDir, database.projectId ?? env['COGNIDOC_PROJECT_ID']),
    databaseURL,
    searchMode,
    embedding: {
      model: provider?.model ?? read(env['COGNIDOC_EMBED_MODEL']) ?? DEFAULT_EMBED_MODEL,
      dimensions,
      apiKey,
      baseURL:
        read(env['RAG_EMBED_BASE_URL']) ??
        read(env['RAG_BASE_URL']) ??
        read(env['OPEN_AI_BASE_URL']) ??
        read(env['OPENAI_BASE_URL']),
      ...(provider ? { provider } : {}),
    },
    tableName: tableFor(dimensions),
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
