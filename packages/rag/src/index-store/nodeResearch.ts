import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type pg from 'pg';
import { warn } from './log';

export type NodeResearchKey = { projectId: string; nodeId: string; fingerprint: string };
type Row = {
  attempt_id: string;
  state: 'running' | 'completed' | 'failed';
  markdown: string | null;
  expired: boolean;
};

const ADDRESS = 'project_id = $1 AND node_id = $2 AND fingerprint = $3';
const OWNER = ADDRESS + " AND state = 'running' AND attempt_id = $4";
const HEARTBEAT_MS = 30_000;
// Возраст попытки сравнивается по часам БД, даже если серверы Вики на разных машинах.
const EXPIRED = "updated_at <= now() - interval '90 seconds'";

/**
 * Одна попытка на версию узла. Во время запросов к авторам соединение свободно.
 * После падения процесса следующая попытка может забрать просроченную строку.
 * Даже если прежний автор вернулся, его attempt_id уже не позволяет писать.
 */
export async function getOrResearchNode(
  pool: pg.Pool,
  key: NodeResearchKey,
  run: () => Promise<string>,
  onWait?: () => void,
  signal?: AbortSignal,
): Promise<{ markdown: string; cached: boolean }> {
  const address = [key.projectId, key.nodeId, key.fingerprint];
  let waiting = false;
  for (;;) {
    signal?.throwIfAborted();
    const {
      rows: [row],
    } = await pool.query<Row>(
      `SELECT attempt_id, state, markdown, ${EXPIRED} AS expired
       FROM cognidoc_node_research WHERE ${ADDRESS}`,
      address,
    );
    signal?.throwIfAborted();
    if (row?.state === 'completed') {
      if (!row.markdown?.trim()) throw new Error('В базе отсутствует текст готового документа.');
      return { markdown: row.markdown, cached: true };
    }
    if (waiting && row?.state === 'failed') {
      throw new Error(
        'Исследование узла на другом сервере завершилось с ошибкой. Повторите запрос.',
      );
    }
    if (!row || row.state === 'failed' || row.expired) {
      const attempt = [...address, randomUUID()];
      const claim = await pool.query(
        `INSERT INTO cognidoc_node_research AS current
           (project_id, node_id, fingerprint, attempt_id, state)
         VALUES ($1, $2, $3, $4, 'running')
         ON CONFLICT (project_id, node_id, fingerprint) DO UPDATE SET
           attempt_id = EXCLUDED.attempt_id, state = 'running', updated_at = now()
         WHERE current.attempt_id = $5 AND
           (current.state = 'failed' OR (current.state = 'running' AND current.${EXPIRED}))`,
        [...attempt, row?.attempt_id],
      );
      if (claim.rowCount === 1) {
        return { markdown: await complete(pool, attempt, run, signal), cached: false };
      }
      // Между SELECT и INSERT другой сервер уже начал работу с этим отпечатком.
    }
    if (!waiting) onWait?.();
    waiting = true;
    await delay(500, undefined, { signal });
  }
}

async function complete(
  pool: pg.Pool,
  attempt: string[],
  run: () => Promise<string>,
  signal?: AbortSignal,
): Promise<string> {
  const timer = setInterval(() => {
    void pool
      .query(`UPDATE cognidoc_node_research SET updated_at = now() WHERE ${OWNER}`, attempt)
      .catch(() => warn('Не удалось продлить время исследования узла.'));
  }, HEARTBEAT_MS);
  timer.unref();
  try {
    signal?.throwIfAborted();
    const markdown = await run();
    signal?.throwIfAborted();
    if (!markdown.trim()) throw new Error('Авторы не подготовили документ по узлу.');
    const saved = await pool.query(
      `UPDATE cognidoc_node_research SET state = 'completed', markdown = $5, updated_at = now()
       WHERE ${OWNER}`,
      [...attempt, markdown],
    );
    if (!saved.rowCount) throw new Error('Эту версию узла уже исследует другой процесс.');
    return markdown;
  } catch (error) {
    // Если БД недоступна, сработает срок действия попытки. Сохраняем причину исходной ошибки.
    await pool
      .query(
        `UPDATE cognidoc_node_research SET state = 'failed', updated_at = now() WHERE ${OWNER}`,
        attempt,
      )
      .catch(() => warn('Не удалось отметить ошибку исследования узла в базе.'));
    throw error;
  } finally {
    clearInterval(timer);
  }
}
