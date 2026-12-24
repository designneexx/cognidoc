import { createHash } from 'node:crypto';
import type { Instructions } from '@cognidoc/apply';
import type pg from 'pg';

export type ChatRecord = { id: string; revision: number; chat: Record<string, unknown> | null };
type Build = { id: string; summary: string; operations: number };

/** Не включаем поколение документации. Повторный запуск генерации не сбрасывает чат. */
export function historyScope(...identity: string[]) {
  return createHash('sha256').update(JSON.stringify(identity)).digest('hex');
}

async function transaction<T>(pool: pg.Pool, work: (client: pg.PoolClient) => Promise<T>) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

// У мирового сервера может быть отдельная база без индекса документации и pgvector.
const preparing = new WeakMap<pg.Pool, Promise<void>>();
function prepare(pool: pg.Pool) {
  let job = preparing.get(pool);
  if (!job) {
    job = transaction(pool, async (client) => {
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtextextended('cognidoc_history_v1', 0))",
      );
      await client.query(`
        CREATE TABLE IF NOT EXISTS cognidoc_chats (
          scope TEXT NOT NULL,
          id TEXT NOT NULL,
          revision BIGINT NOT NULL,
          chat JSONB,
          PRIMARY KEY (scope, id),
          UNIQUE (scope, revision)
        );
        CREATE TABLE IF NOT EXISTS cognidoc_plans (
          scope TEXT NOT NULL,
          id TEXT NOT NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          instructions JSONB NOT NULL,
          PRIMARY KEY (scope, id)
        );
      `);
    }).catch((error) => {
      preparing.delete(pool);
      throw error;
    });
    preparing.set(pool, job);
  }
  return job;
}

export function historyStore(pool: pg.Pool, scope: string) {
  return {
    async changes(after: number) {
      await prepare(pool);
      const { rows } = await pool.query<ChatRecord>(
        `SELECT id, revision::float8 AS revision, chat FROM cognidoc_chats
         WHERE scope=$1 AND revision>$2 ORDER BY revision`,
        [scope, after],
      );
      return { cursor: rows.at(-1)?.revision ?? after, items: rows };
    },
    async save(id: string, revision: number, chat: ChatRecord['chat']) {
      await prepare(pool);
      return transaction(pool, async (client) => {
        // Упорядочиваем именно фиксацию, иначе параллельные транзакции с
        // nextval() могут пропустить запись при чтении после cursor.
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [scope]);
        const found = await client.query<ChatRecord>(
          'SELECT id, revision::float8 AS revision, chat FROM cognidoc_chats WHERE scope=$1 AND id=$2',
          [scope, id],
        );
        const previous = found.rows[0];
        // После удаления остаются только id и версия. Поздний пакет не оживит чат.
        if (
          previous
            ? previous.revision !== revision ||
              !previous.chat ||
              (chat && previous.chat.mode !== chat.mode)
            : revision !== 0 || !chat
        ) {
          return { ok: false, record: previous ?? { id, revision: 0, chat: null } };
        }
        const { rows } = await client.query<ChatRecord>(
          `INSERT INTO cognidoc_chats(scope,id,revision,chat)
           VALUES ($1,$2,(SELECT COALESCE(MAX(revision),0)+1 FROM cognidoc_chats WHERE scope=$1),$3)
           ON CONFLICT(scope,id) DO UPDATE SET revision=EXCLUDED.revision, chat=EXCLUDED.chat
           RETURNING id, revision::float8 AS revision, chat`,
          [scope, id, chat],
        );
        return { ok: true, record: rows[0]! };
      });
    },
    async publish(id: string, instructions: Instructions) {
      await prepare(pool);
      await pool.query('INSERT INTO cognidoc_plans(scope,id,instructions) VALUES ($1,$2,$3)', [
        scope,
        id,
        instructions,
      ]);
    },
    async plan(id: string) {
      await prepare(pool);
      const { rows } = await pool.query<{ instructions: Instructions }>(
        'SELECT instructions FROM cognidoc_plans WHERE scope=$1 AND id=$2',
        [scope, id],
      );
      return rows[0]?.instructions;
    },
    async list() {
      await prepare(pool);
      const { rows } = await pool.query<Build>(
        `SELECT id, instructions->>'summary' AS summary,
          jsonb_array_length(instructions->'operations') AS operations
          FROM cognidoc_plans WHERE scope=$1 AND jsonb_array_length(instructions->'operations')>0
          ORDER BY created_at DESC,id`,
        [scope],
      );
      return rows;
    },
  };
}

export type HistoryStore = ReturnType<typeof historyStore>;
