import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { Server } from 'node:http';
import { workspaceRootId } from '@cognidoc/apply';
import express from 'express';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { registerSharedHistory, registerWorldHistory } from '../history/routes';
import { historyStore } from '../history/store';
import { createApp } from '../server';
import type { Wiki } from '../wiki';

const database = vi.hoisted(() => process.env['COGNIDOC_DATABASE_URL']);
const chatRecord = z.object({
  revision: z.number(),
  chat: z.object({ title: z.string(), messages: z.array(z.unknown()) }),
});
const builds = z.object({ plans: z.array(z.object({ url: z.string() }).passthrough()) });
const initial = {
  id: 'chat-a',
  title: 'Билеты',
  pinned: false,
  createdAt: 1,
  updatedAt: 2,
  draft: '',
  mode: 'plan',
  messages: [
    { role: 'user', content: 'Какие изменения?' },
    { role: 'assistant', content: 'Ищу', run: { controlToken: 'private' }, streaming: true },
  ],
  world: { scope: 'all' },
};
const request = (chat: unknown, revision = 0) => ({
  method: 'PUT',
  body: JSON.stringify({ chat, revision }),
  headers: { 'Content-Type': 'application/json' },
});
const servers: Server[] = [];
async function listen(app: express.Express) {
  const server = app.listen(0, '127.0.0.1');
  servers.push(server);
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Нет порта');
  return 'http://127.0.0.1:' + address.port;
}

describe.skipIf(!database)('Общая история RAG и планы в PostgreSQL', () => {
  let pool: pg.Pool;
  let admin: pg.Pool;
  let wiki: Wiki;
  let url: string;
  let rootId: string;
  const schema = 'test_history_' + randomUUID().replaceAll('-', '');
  const target = { universe: 'По пути', galaxyName: 'rail', world: false };
  beforeAll(async () => {
    admin = new pg.Pool({ connectionString: database });
    await admin.query('CREATE SCHEMA ' + schema);
    pool = new pg.Pool({ connectionString: database, options: '-c search_path=' + schema });
    rootId = await workspaceRootId('.');
    wiki = {
      index: () => ({ pool, config: { projectId: 'test' } }),
      size: () => 1,
      plan: async (task: string) => ({
        instructions: {
          version: 1,
          summary: task,
          steps: [],
          operations: task === 'skip' ? [] : [{ op: 'write', path: 'x.ts', content: 'x' }],
        },
        diffs: [],
        report: '',
        missing: [],
        files: [],
        sources: [],
      }),
    } as unknown as Wiki;
    url = await listen(await createApp('.', {}, undefined, target, wiki));
  });
  afterAll(async () => {
    for (const server of servers) {
      server.close();
      server.closeAllConnections();
    }
    await pool.end();
    await admin.query('DROP SCHEMA ' + schema + ' CASCADE');
    await admin.end();
  });
  it('синхронизирует два клиента, сохраняет поток и не восстанавливает удалённые чаты', async () => {
    const api = url + '/api/chats';
    const item = api + '/' + initial.id;
    const { chatScope } = z
      .object({ chatScope: z.string() })
      .parse(await (await fetch(url + '/api/health')).json());
    expect((await fetch(api + '?rootId=other')).status).toBe(409);
    expect((await fetch(api + '?chatScope=other')).status).toBe(412);
    expect((await fetch(item, request({ ...initial, id: 'bad' }))).status).toBe(400);
    const first = await (await fetch(item, request(initial))).json();
    const stored = chatRecord.parse(first);
    expect(stored.revision).toBe(1);
    expect(stored.chat.messages[1]).toEqual({ role: 'assistant', content: 'Ищу', streaming: true });
    const second = await listen(await createApp('.', {}, undefined, target, wiki));
    const list = await (await fetch(second + '/api/chats?chatScope=' + chatScope)).json();
    expect(list).toEqual({ cursor: 1, items: [first] });
    const competing = await Promise.all(
      [item, second + '/api/chats/chat-a'].map((uri, i) =>
        fetch(uri, request({ ...initial, title: String(i) }, 1)),
      ),
    );
    expect(competing.map((r) => r.status).sort()).toEqual([200, 409]);
    const records = await Promise.all(competing.map((r) => r.json()));
    expect(records[0]).toEqual(records[1]);
    expect((await fetch(item, request({ ...initial, mode: 'ask' }, 2))).status).toBe(409);
    expect(await (await fetch(api + '?after=1')).json()).toEqual({
      cursor: 2,
      items: [records[0]],
    });
    expect(await (await fetch(item + '?revision=2', { method: 'DELETE' })).json()).toEqual({
      revision: 3,
      id: initial.id,
      chat: null,
    });
    expect((await fetch(item, request(initial, 0))).status).toBe(409);
    expect((await fetch(item, request(initial, 3))).status).toBe(409);
    expect(await (await fetch(api + '?after=3')).json()).toEqual({ cursor: 3, items: [] });
  });
  it('разделяет историю разных вселенных и локальный чат, в том числе при делегировании', async () => {
    vi.stubEnv('COGNIDOC_DATABASE_URL', '');
    try {
      const member = express();
      member.use(express.json());
      registerSharedHistory(member, pool, { ...target, projectId: 'test', rootId });
      const owner = await listen(member);
      const world = async (root: string) => {
        const app = express();
        app.use(express.json());
        registerWorldHistory(
          app,
          {},
          target.universe,
          [{ url: owner, galaxyName: target.galaxyName }],
          root,
        );
        return (await listen(app)) + '/api/chats';
      };
      const a = await world(rootId);
      expect((await fetch(a + '/chat-a', request(initial))).status).toBe(200);
      const b = await world('second');
      expect(await (await fetch(b)).json()).toEqual({ cursor: 0, items: [] });
      expect(await (await fetch(await world(rootId))).json()).toMatchObject({
        items: [{ chat: { title: initial.title } }],
      });
      expect(await (await fetch(url + '/api/chats')).json()).toMatchObject({
        items: [{ chat: null }],
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it('после перезапуска отдаёт только план с операциями и только своей рабочей папке', async () => {
    const make = async (task: string) =>
      fetch(url + '/api/plan', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ task }),
      });
    expect(await (await make('напиши')).text()).toContain('"type":"done"');
    expect(await (await make('skip')).text()).toContain('"type":"done"');
    const restarted = await listen(await createApp('.', {}, undefined, target, wiki));
    const api = restarted + '/api/builds?rootId=';
    expect(await (await fetch(api + 'other')).json()).toMatchObject({ plans: [] });
    const { plans } = builds.parse(await (await fetch(api + rootId)).json());
    expect(plans).toHaveLength(1);
    expect(plans[0]).toMatchObject({
      operations: 1,
      target: { galaxyName: 'rail', rootId },
      summary: 'напиши',
    });
    expect(await (await fetch(plans[0]!.url)).json()).toMatchObject({
      operations: [{ content: 'x' }],
    });
    expect((await fetch(plans[0]!.url.replace('rail', 'bus'))).status).toBe(409);
    const other = await listen(
      await createApp('.', {}, undefined, { ...target, universe: 'Другая' }, wiki),
    );
    expect(await (await fetch(other + '/api/builds')).json()).toMatchObject({ plans: [] });
  });
  it('параллельные обновления разных записей не теряются при пошаговом чтении', async () => {
    const db = historyStore(pool, 'parallel');
    await Promise.all(['one', 'two', 'three'].map((id) => db.save(id, 0, { ...initial, id })));
    const remaining = await db.changes(1);
    expect(remaining.items.map((i) => i.revision)).toEqual([2, 3]);
    expect(remaining.cursor).toBe(3);
  });
});
