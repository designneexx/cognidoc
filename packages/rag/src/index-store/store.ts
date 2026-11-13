import { OpenAIEmbedding } from '@llamaindex/openai';
import type { BaseEmbedding } from 'llamaindex';
import pg from 'pg';
import type { IndexStoreConfig } from './config';

/**
 * Соединение с PostgreSQL и подготовка схемы.
 *
 * Пул создаётся один раз и живёт столько же, сколько процесс: соединение в
 * каждом обработчике стоило бы рукопожатия на каждый вопрос. Закрывается он
 * вызывающим при завершении.
 *
 * `performSetup` адаптера выключен намеренно: он выполняет `CREATE TABLE` и
 * `CREATE EXTENSION`, а права на расширение есть не у всех. Схему готовит
 * приложение и говорит об отсутствии pgvector понятным текстом.
 */

export function createPool(config: IndexStoreConfig): pg.Pool {
  return new pg.Pool({
    connectionString: config.databaseURL,
    /**
     * Потолок выше прежних четырёх.
     *
     * Поиск идёт параллельно разбору файлов, а `pg-pool` держит клиент
     * до конца запроса. Четыре клиента на прогон с `concurrency: 4` — это
     * ровно столько, сколько нужно одному этапу; любой лишний запрос встаёт
     * в очередь и ждёт `connectionTimeoutMillis`, а потом падает сообщением
     * «timeout exceeded when trying to connect», которое выглядит как отказ
     * базы, хотя база жива.
     */
    max: 10,
    connectionTimeoutMillis: config.connectionTimeoutMs,
    // Простаивающее соединение может умереть на стороне сервера (network
    // restart, таймаут контейнера). Без этой проверки пул выдаёт мёртвый
    // клиент, и поиск падает на первом же запросе к нему.
    idleTimeoutMillis: 30_000,
    keepAlive: true,
  });
}

export function createEmbedding(config: IndexStoreConfig): BaseEmbedding {
  return new OpenAIEmbedding({
    model: config.embedding.model,
    dimensions: config.embedding.dimensions,
    apiKey: config.embedding.apiKey,
    ...(config.embedding.baseURL ? { baseURL: config.embedding.baseURL } : {}),
    // Пачка крупнее штатной десятки: синхронизация корпуса — тысячи фрагментов.
    embedBatchSize: 64,
  });
}

/**
 * Проверяет, что pgvector установлен.
 *
 * Две причины отказа различаются намеренно, потому что лечатся они по-разному:
 * расширения может не быть в образе PostgreSQL (официальный `postgres` его не
 * содержит) — тогда нужен другой образ; либо расширение есть, но `CREATE
 * EXTENSION` не хватает прав — тогда нужен администратор базы. Сообщение
 * «не хватает прав» на образе без pgvector отправляло бы искать виноватого
 * не там.
 */
export async function ensureVectorExtension(pool: pg.Pool): Promise<void> {
  const present = await pool.query(`SELECT 1 FROM pg_extension WHERE extname = 'vector'`);
  if (present.rowCount) return;

  try {
    await pool.query('CREATE EXTENSION IF NOT EXISTS vector');

    return;
  } catch (error) {
    const available = await pool.query(
      `SELECT 1 FROM pg_available_extensions WHERE name = 'vector'`,
    );

    if (!available.rowCount) {
      throw new Error(
        'В этом образе PostgreSQL нет pgvector. Возьми образ с расширением, например ' +
          'pgvector/pgvector:pg18, или установи пакет postgresql-<версия>-pgvector.',
      );
    }

    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Расширение pgvector есть в системе, но создать его не удалось: ${reason}. ` +
        'Обычно нужны права: CREATE EXTENSION vector; под суперпользователем.',
    );
  }
}

/** Размерность существующей таблицы: `undefined` — таблицы ещё нет. */
async function tableDimensions(pool: pg.Pool, table: string): Promise<number | undefined> {
  const result = await pool.query<{ dim: number | null }>(
    `SELECT atttypmod AS dim
       FROM pg_attribute
      WHERE attrelid = to_regclass($1) AND attname = 'embeddings'`,
    [table],
  );

  const dim = result.rows[0]?.dim;

  return typeof dim === 'number' && dim > 0 ? dim : undefined;
}

/**
 * Таблица векторов под текущую размерность.
 *
 * Размерность зашита в имя таблицы на уровне конфигурации, поэтому несовпадение
 * здесь означает, что таблицу создал кто-то другой с тем же именем. Молча
 * писать в неё нельзя: вставка упадёт на первой же строке, и причина будет
 * выглядеть как ошибка синхронизации, а не как смена модели.
 */
export async function ensureVectorTable(
  pool: pg.Pool,
  table: string,
  dimensions: number,
): Promise<void> {
  const existing = await tableDimensions(pool, table);

  if (existing !== undefined && existing !== dimensions) {
    throw new Error(
      `Таблица ${table} создана под размерность ${existing}, а настроена ${dimensions}. ` +
        'Смени COGNIDOC_EMBED_DIMENSIONS или имя таблицы и переиндексируй корпус.',
    );
  }

  await pool.query(`CREATE TABLE IF NOT EXISTS ${table}(
    id uuid DEFAULT gen_random_uuid() PRIMARY KEY,
    external_id VARCHAR,
    collection VARCHAR,
    document TEXT,
    metadata JSONB DEFAULT '{}',
    embeddings VECTOR(${dimensions})
  )`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_${table}_collection ON ${table} (collection)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_${table}_external_id ON ${table} (external_id)`);
}
