import { once } from 'node:events';
import type { Server } from 'node:http';
import type { AnomalyTurn } from '@cognidoc/contracts';
import express from 'express';
import pg from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { anomalyHistory } from '../anomalies/history';
import { registerSharedHistory, registerWorldHistory, sharedHistory } from '../history/routes';
import { historyStore, type ChatRecord } from '../history/store';

// Реальные маршруты, проверки ревизий и областей historyStore. Вместо базы
// у каждого тестового пула своя память, даже при наличии URL в окружении.
vi.mock('pg', () => ({
  default: {
    Pool: class {
      private records = new Map<string, ChatRecord[]>();
      on = vi.fn();
      connect() {
        return this;
      }
      release = vi.fn();
      query(
        sql: string,
        [scope, key, chat]: [string?, (string | number)?, ChatRecord['chat']?] = [],
      ) {
        if (!scope) return { rows: [] };
        const rows = this.records.get(scope) ?? [];
        if (sql.includes('INSERT INTO cognidoc_chats')) {
          const record = {
            id: String(key),
            revision: (rows.at(-1)?.revision ?? 0) + 1,
            chat: chat ?? null,
          };
          this.records.set(scope, [...rows.filter((r) => r.id !== key), record]);
          return { rows: [record] };
        }
        return {
          rows: rows.filter((r) => (typeof key === 'number' ? r.revision > key : r.id === key)),
        };
      }
    },
  },
}));

const servers: Server[] = [];
async function listen(app: express.Express) {
  const server = app.listen(0, '127.0.0.1');
  servers.push(server);
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Нет порта');
  return 'http://127.0.0.1:' + address.port;
}

afterEach(() => {
  for (const server of servers.splice(0)) {
    server.close();
    server.closeAllConnections();
  }
  vi.unstubAllEnvs();
});

const empty = { revision: 0, turns: [] };
function turn(question: string): AnomalyTurn {
  return {
    question,
    createdAt: '2026-01-01T00:00:00Z',
    elapsedMs: 42,
    tokenCeiling: 10,
    calls: 1,
    results: [
      {
        projectId: 'local',
        generatedAt: '2025-12-31',
        summary: 'Нужно проверить',
        partial: false,
        paths: ['a.ts'],
        signals: [
          {
            id: 'node:a',
            title: 'Проверка',
            basis: 'usage',
            kind: 'manual',
            observation: 'Возвращает 4000',
            expectation: 'Не подтверждено',
            alternatives: [],
            missing: [],
            evidence: [
              {
                id: 'e',
                projectId: 'local',
                nodeId: 'a',
                relPath: 'a.ts',
                fromLine: 2,
                toLine: 4,
                excerpt: 'return x / y',
                role: 'observation',
                fingerprint: 'hash',
              },
            ],
          },
        ],
      },
    ],
  };
}

describe('история Аномалий', () => {
  it('хранит последние 20 реплик отдельно от Вики и различает все галактики и имя all', async () => {
    const pool = new pg.Pool();
    const history = anomalyHistory(pool, 'root');
    const chats = historyStore(pool, 'root');
    await chats.save('anomaly-chat', 0, { mode: 'ask' });
    expect(await history.load()).toEqual(empty);
    const list = Array.from({ length: 22 }, (_, i) => turn(String(i)));
    expect(await history.save(undefined, 0, list)).toEqual({ revision: 1, turns: list.slice(-20) });
    expect(await anomalyHistory(pool, 'root').load()).toEqual({
      revision: 1,
      turns: list.slice(-20),
    });
    expect(await history.load('all')).toEqual(empty);
    expect(await anomalyHistory(pool, 'other').load()).toEqual(empty);
    expect(await chats.changes(0)).toEqual({
      cursor: 1,
      items: [{ id: 'anomaly-chat', revision: 1, chat: { mode: 'ask' } }],
    });
  });
  it('центр с БД после очистки отвергает старый ответ и принимает новый', async () => {
    const history = registerWorldHistory(
      express(),
      { database: { url: 'postgresql://test' } },
      'w',
      [],
      'root',
    );
    const first = await history.save('one', 0, [turn('a')]);
    expect(first?.revision).toBe(1);
    expect(await history.save('one', 1, [])).toEqual({ revision: 2, turns: [] });
    expect(await history.save('one', 1, [turn('поздний')])).toBeUndefined();
    expect(await history.load('one')).toEqual({ revision: 2, turns: [] });
    expect(await history.save('one', 2, [turn('b')])).toEqual({ revision: 3, turns: [turn('b')] });
    expect(await history.load()).toEqual(empty);
  });
  it('без БД делегирует владельцу, проверяет привязку и отделяет разные центры и галактики', async () => {
    vi.stubEnv('COGNIDOC_DATABASE_URL', '');
    const pool = new pg.Pool();
    const member = express();
    member.use(express.json());
    registerSharedHistory(member, pool, {
      galaxyName: 'a',
      universe: 'w',
      rootId: 'r',
      projectId: 'p',
    });
    const url = await listen(member);
    const world = (root = 'root', universe = 'w') =>
      registerWorldHistory(
        express(),
        {},
        universe,
        [
          { galaxyName: 'b', url },
          { galaxyName: 'a', url },
        ],
        root,
      );
    const history = world();
    expect((await fetch(url + sharedHistory + '/anomalies/turns')).status).toBe(409);
    expect(await history.load()).toEqual(empty);
    const list = Array.from({ length: 21 }, (_, i) => turn(String(i)));
    expect(await history.save(undefined, 0, list)).toEqual({ revision: 1, turns: list.slice(1) });
    expect(await history.save('b', 0, [turn('b')])).toEqual({ revision: 1, turns: [turn('b')] });
    expect(await world().load('b')).toEqual({ revision: 1, turns: [turn('b')] });
    expect(await world().load('a')).toEqual(empty);
    expect(await world('other').load()).toEqual(empty);
    expect(await world().save('b', 0, [])).toBeUndefined();
    expect(await history.save(undefined, 1, [])).toEqual({ revision: 2, turns: [] });
    expect(await world().save(undefined, 2, [turn('c')])).toEqual({
      revision: 3,
      turns: [turn('c')],
    });
    await expect(world('root', 'other').save('b', 0, [])).rejects.toThrow('недоступна');
  });
});
