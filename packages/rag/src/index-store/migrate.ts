import { readdir, readFile } from 'node:fs/promises';
import { join } from 'pathe';
import type pg from 'pg';

/**
 * Миграции схемы индекса.
 *
 * Соглашения по миграциям в репозитории не было, поэтому выбран самый
 * проверяемый способ: SQL-файлы рядом с кодом и таблица применённых версий.
 * Миграция идемпотентна (`IF NOT EXISTS`), а версия записывается в той же
 * транзакции — повторный запуск ничего не ломает, прерванный не оставляет
 * полусостояния.
 */

const MIGRATIONS_DIR = join(__dirname, 'migrations');

export type MigrationResult = { applied: string[]; skipped: string[] };

/** Читает файлы миграций по имени: `001_init.sql`, `002_...sql`. */
async function migrationFiles(): Promise<{ version: string; sql: string }[]> {
  const names = (await readdir(MIGRATIONS_DIR)).filter((name) => name.endsWith('.sql')).sort();

  return Promise.all(
    names.map(async (name) => ({
      version: name,
      sql: await readFile(join(MIGRATIONS_DIR, name), 'utf8'),
    })),
  );
}

/**
 * Применяет недостающие миграции.
 *
 * Таблица версий создаётся здесь же: без неё первая миграция некуда записать
 * факт применения, а проверять схему по наличию колонок — хрупко.
 */
export async function migrate(pool: pg.Pool): Promise<MigrationResult> {
  const files = await migrationFiles();
  const client = await pool.connect();

  try {
    await client.query('BEGIN');
    // При одновременном первом запуске галактик блокируем и создание таблицы версий.
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('cognidoc_migrations', 0))");
    await client.query(`
      CREATE TABLE IF NOT EXISTS cognidoc_migrations (
        version TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);

    const done = await client.query<{ version: string }>('SELECT version FROM cognidoc_migrations');
    const known = new Set(done.rows.map((row) => row.version));
    const applied: string[] = [];
    const skipped: string[] = [];

    for (const migration of files) {
      if (known.has(migration.version)) {
        skipped.push(migration.version);
        continue;
      }

      await client.query(migration.sql);
      await client.query('INSERT INTO cognidoc_migrations (version) VALUES ($1)', [
        migration.version,
      ]);
      applied.push(migration.version);
    }

    await client.query('COMMIT');
    return { applied, skipped };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
