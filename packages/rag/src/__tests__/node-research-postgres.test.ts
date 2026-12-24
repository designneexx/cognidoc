import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { migrate } from '../index-store/migrate';
import { getOrResearchNode } from '../index-store/nodeResearch';

const connectionString = process.env['COGNIDOC_DATABASE_URL'];
const schema = 'test_research_' + randomUUID().replaceAll('-', '');
const key = { projectId: 'workspace', nodeId: 'function', fingerprint: 'v1' };
const document = '# Расчёт\n\n## Реализация\n\nВычисляет сумму.\n';

// Два независимых пула моделируют разные процессы API. В каждом доступно
// только одно соединение, чтобы выявить его удержание во время вызова авторов.
describe.skipIf(!connectionString)('адресные документы в PostgreSQL', () => {
  let admin: pg.Pool;
  let first: pg.Pool;
  let second: pg.Pool;

  beforeAll(async () => {
    admin = new pg.Pool({ connectionString });
    await admin.query(`CREATE SCHEMA ${schema}`);
    const config = {
      connectionString,
      options: '-c search_path=' + schema,
      max: 1,
      connectionTimeoutMillis: 2000,
    };
    first = new pg.Pool(config);
    second = new pg.Pool(config);
    // Две галактики впервые запущены одновременно с общей пустой схемой.
    const initial = await Promise.all([migrate(first), migrate(second)]);
    const applied = initial.flatMap((result) => result.applied);
    expect(applied).toContain('004_node_research.sql');
    expect(initial.flatMap((result) => result.skipped)).toEqual(applied);
  });

  afterAll(async () => {
    await Promise.all([first?.end(), second?.end()]);
    try {
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    } finally {
      await admin.end();
    }
  });

  it('возвращает готовый Markdown при том же проекте, узле и отпечатке', async () => {
    expect((await migrate(second)).skipped).toContain('004_node_research.sql');
    const run = vi.fn(async () => document);
    expect(await getOrResearchNode(first, key, run)).toEqual({ markdown: document, cached: false });
    expect(await getOrResearchNode(second, key, run)).toEqual({ markdown: document, cached: true });
    expect(run).toHaveBeenCalledTimes(1);
    for (const change of [{ projectId: 'other' }, { nodeId: 'another' }, { fingerprint: 'v2' }]) {
      expect((await getOrResearchNode(second, { ...key, ...change }, run)).cached).toBe(false);
    }
    expect(run).toHaveBeenCalledTimes(4);
  });

  it('рассылает результат одной попытки параллельным клиентам', async () => {
    const address = { ...key, nodeId: 'parallel' };
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    const run = vi.fn(async () => {
      await waiting;
      const { rows } = await first.query(
        'SELECT state, markdown FROM cognidoc_node_research WHERE node_id=$1',
        [address.nodeId],
      );
      expect(rows).toEqual([{ state: 'running', markdown: null }]);
      return document;
    });
    const [a, b] = await Promise.all([
      getOrResearchNode(first, address, run, release),
      getOrResearchNode(second, address, run, release),
    ]);
    expect([a.cached, b.cached].sort()).toEqual([false, true]);
    expect(a.markdown).toBe(b.markdown);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('отмечает ошибку, не сохраняет пустой документ и допускает следующую попытку', async () => {
    const address = { ...key, nodeId: 'retry' };
    const error = new Error('Изменились исходники');
    await expect(
      getOrResearchNode(first, address, async () => {
        throw error;
      }),
    ).rejects.toBe(error);
    await expect(getOrResearchNode(second, address, async () => ' \n\t')).rejects.toThrow(
      'не подготовили',
    );
    const { rows } = await second.query(
      'SELECT state, markdown FROM cognidoc_node_research WHERE node_id=$1',
      [address.nodeId],
    );
    expect(rows).toEqual([{ state: 'failed', markdown: null }]);
    expect(await getOrResearchNode(first, address, async () => document)).toEqual({
      cached: false,
      markdown: document,
    });
  });

  it('после сбоя передаёт ошибку ожидающему процессу без платного автоповтора', async () => {
    const address = { ...key, nodeId: 'concurrent-error' };
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    const run = vi.fn(async () => {
      await waiting;
      throw new Error('Сбой');
    });
    const attempts = await Promise.allSettled([
      getOrResearchNode(first, address, run, release),
      getOrResearchNode(second, address, run, release),
    ]);
    expect(attempts.map((a) => a.status)).toEqual(['rejected', 'rejected']);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('обновляет отметку долгого исследования и останавливает таймер после записи', async () => {
    const address = { ...key, nodeId: 'heartbeat' };
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      await getOrResearchNode(first, address, async () => {
        await first.query(
          "UPDATE cognidoc_node_research SET updated_at = now() - interval '1 minute' WHERE node_id = $1",
          [address.nodeId],
        );
        vi.advanceTimersByTime(30_000);
        const { rows } = await first.query(
          "SELECT updated_at > now() - interval '10 seconds' AS alive FROM cognidoc_node_research WHERE node_id = $1",
          [address.nodeId],
        );
        expect(rows).toEqual([{ alive: true }]);
        return document;
      });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('восстанавливает заброшенную попытку и защищает новый результат от старого автора', async () => {
    const address = { ...key, nodeId: 'abandoned' };
    await expect(
      getOrResearchNode(first, address, async () => {
        await second.query(
          "UPDATE cognidoc_node_research SET updated_at = now() - interval '5 minutes' WHERE node_id = $1",
          [address.nodeId],
        );
        const next = await getOrResearchNode(second, address, async () => document);
        expect(next.cached).toBe(false);
        return 'Устаревший результат';
      }),
    ).rejects.toThrow('другой процесс');
    expect(await getOrResearchNode(first, address, async () => 'Ошибка')).toEqual({
      cached: true,
      markdown: document,
    });
  });
});
