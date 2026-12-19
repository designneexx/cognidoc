import { EventEmitter } from 'node:events';
import type pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { withProjectLock } from '../index-store/projectLock';

function database(lock = 0, idle: number | null = 0, failure?: Error) {
  const settings = [{ name: 'lock_timeout', ms: lock }];
  if (idle !== null) settings.push({ name: 'idle_session_timeout', ms: idle });
  const client = Object.assign(new EventEmitter(), {
    query: vi.fn(async (sql: string, params?: unknown[]) => {
      if (sql.includes('pg_settings')) return { rows: settings };
      if (sql.includes('pg_advisory_lock') && failure) throw failure;
      return { rows: [], params };
    }),
    release: vi.fn(),
  });
  const pool = { connect: vi.fn(async () => client) } as unknown as pg.Pool;
  return { pool, client };
}

describe('блокировка публикации проекта', () => {
  it('ограничивает ожидание и простой одной сессии и закрывает её после записи', async () => {
    const { pool, client } = database();
    const result = await withProjectLock(pool, 'project', undefined, async (connection) => {
      expect(connection).toBe(client);
      expect(client.release).not.toHaveBeenCalled();
      expect(client.query).toHaveBeenLastCalledWith('SELECT pg_advisory_lock(hashtext($1))', [
        'project',
      ]);
      await connection.query('SELECT 1');
      return 'published';
    });
    expect(result).toBe('published');
    expect(client.query).toHaveBeenCalledWith(expect.stringContaining("'lock_timeout'"), [
      '30000ms',
    ]);
    expect(client.query).toHaveBeenCalledWith(expect.stringContaining("'idle_session_timeout'"), [
      '900000ms',
    ]);
    expect(client.query.mock.calls.some(([sql]) => sql.includes('BEGIN'))).toBe(false);
    expect(client.release).toHaveBeenCalledExactlyOnceWith(true);
    expect(client.listenerCount('error')).toBe(0);
  });

  it('не увеличивает более короткие ограничения PostgreSQL', async () => {
    const { pool, client } = database(750, 90_000);
    await withProjectLock(pool, 'project', 5000, async () => {});
    expect(client.query).toHaveBeenCalledWith(expect.stringContaining("'lock_timeout'"), ['750ms']);
    expect(client.query).not.toHaveBeenCalledWith(
      expect.stringContaining("set_config('idle_"),
      expect.anything(),
    );
  });

  it('работает на сервере до PostgreSQL 14 без idle_session_timeout', async () => {
    const { pool, client } = database(60000, null);
    await withProjectLock(pool, 'project', 5000, async () => {});
    expect(client.query).toHaveBeenCalledWith(expect.stringContaining("'lock_timeout'"), [
      '5000ms',
    ]);
    expect(client.query).not.toHaveBeenCalledWith(
      expect.stringContaining("set_config('idle_"),
      expect.anything(),
    );
  });

  it('прекращает ожидание занятого проекта без записи и без деталей подключения', async () => {
    const failure = Object.assign(new Error('private connection details'), { code: '55P03' });
    const { pool, client } = database(0, 0, failure);
    const run = vi.fn();
    const result = withProjectLock(pool, 'project', 1500, run);
    await expect(result).rejects.toThrow(/Проект занят.*1500 мс/);
    await expect(result).rejects.not.toThrow('private');
    expect(run).not.toHaveBeenCalled();
    expect(client.release).toHaveBeenCalledExactlyOnceWith(true);
  });

  it('сохраняет ошибку записи и закрывает сессию при неудаче', async () => {
    const { pool, client } = database();
    const error = Object.assign(new Error('write blocked'), { code: '55P03' });
    await expect(
      withProjectLock(pool, 'project', 2000, async () => {
        throw error;
      }),
    ).rejects.toBe(error);
    expect(client.release).toHaveBeenCalledExactlyOnceWith(true);
  });

  it('разрыв соединения в паузе между запросами не оставляет необработанный error', async () => {
    const { pool, client } = database();
    const result = withProjectLock(pool, 'project', undefined, async () => {
      client.emit('error', new Error('idle session timeout'));
      client.emit('error', new Error('connection terminated'));
    });
    await expect(result).rejects.toThrow('Потеряно соединение');
    expect(client.release).toHaveBeenCalledExactlyOnceWith(true);
    expect(client.listenerCount('error')).toBe(0);
  });
});
