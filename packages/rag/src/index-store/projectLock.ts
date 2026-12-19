import type pg from 'pg';

const DEFAULT_WAIT_MS = 30_000;
// У встроенного провайдера одна пачка может занять 11 попыток по минуте с паузами.
const IDLE_LIMIT_MS = 15 * 60_000;

async function configureSession(client: pg.PoolClient, timeoutMs?: number): Promise<number> {
  const wait =
    timeoutMs && Number.isInteger(timeoutMs) && timeoutMs > 0
      ? Math.min(timeoutMs, 2_147_483_647)
      : DEFAULT_WAIT_MS;
  // В pg_settings обе величины в мс. До PostgreSQL 14 второй настройки нет.
  const { rows } = await client.query<{ name: string; ms: number }>(
    `SELECT name, setting::int AS ms FROM pg_settings
      WHERE name IN ('lock_timeout', 'idle_session_timeout')`,
  );
  const settings = new Map(rows.map(({ name, ms }) => [name, ms]));
  const limit = Math.min(settings.get('lock_timeout') || wait, wait);
  await client.query("SELECT set_config('lock_timeout', $1, false)", [limit + 'ms']);
  const idle = settings.get('idle_session_timeout');
  if (idle !== undefined && (idle === 0 || idle > IDLE_LIMIT_MS)) {
    await client.query("SELECT set_config('idle_session_timeout', $1, false)", [
      IDLE_LIMIT_MS + 'ms',
    ]);
  }
  return limit;
}

/**
 * Весь вывод поколения выполняется на той же сессии, что и блокировка проекта.
 * Отдельные пачки могут фиксироваться между обращениями к модели без открытой
 * транзакции. Если соединение потеряно, продолжить запись с другого нельзя.
 */
export async function withProjectLock<T>(
  pool: pg.Pool,
  projectId: string,
  timeoutMs: number | undefined,
  run: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  let disconnected = false;
  // При разрыве между запросами pg сообщает об ошибке событием, а не через query.
  const onError = () => {
    disconnected = true;
  };
  client.on?.('error', onError);
  try {
    const limit = await configureSession(client, timeoutMs);
    try {
      await client.query('SELECT pg_advisory_lock(hashtext($1))', [projectId]);
    } catch (error) {
      if ((error as { code?: string })?.code === '55P03') {
        throw new Error(
          `Проект занят другой публикацией. Блокировка PostgreSQL не освободилась за ${limit} мс. ` +
            'Проверьте активные прогоны и повторите индексацию.',
        );
      }
      throw error;
    }
    if (disconnected) throw new Error('Потеряно соединение с PostgreSQL перед публикацией.');
    const result = await run(client);
    if (disconnected) throw new Error('Потеряно соединение с PostgreSQL во время публикации.');
    return result;
  } finally {
    // Одноразовая сессия. Её закрытие снимает advisory lock даже при ошибке
    // внутри транзакции и не оставляет в пуле изменённых таймаутов.
    client.release(true);
    client.off?.('error', onError);
  }
}
