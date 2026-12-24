import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { Server } from 'node:http';
import type { DeepNodePlan, WorldMember } from '@cognidoc/contracts';
import express from 'express';
import { afterEach, expect, it, vi } from 'vitest';
import type { createNodeDocuments } from '../research/nodeDocument';
import { registerNodeRoutes } from '../research/nodeRoutes';
import { worldClient } from '../world/client';
import { bindWorldNodeRequests, registerWorldNodeRoutes } from '../world/nodeRoutes';

const servers: Server[] = [];
async function listen(app: express.Express) {
  const server = app.listen(0, '127.0.0.1');
  servers.push(server);
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Нет порта');
  return 'http://127.0.0.1:' + address.port;
}
afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
          server.closeAllConnections();
        }),
    ),
  );
});
const node = { nodeId: 'read', generatedAt: 'now' };
const root = {
  id: node.nodeId,
  name: 'read',
  kind: 'function',
  relPath: 'index.ts',
  fromLine: 2,
  toLine: 4,
  role: 'root' as const,
  depth: 0,
};
const run = { ...node, version: 'v', runId: randomUUID(), selected: [] };
type Docs = ReturnType<typeof createNodeDocuments>;
async function member(galaxyName: string) {
  const target = { galaxyName, universe: 'test', projectId: galaxyName, rootId: 'f'.repeat(64) };
  const current = { generation: 'current' };
  const app = express();
  app.use(express.json());
  app.get('/api/health', (_req, res) => res.json({ target }));
  app.get('/api/world/member', (_req, res) =>
    res.json({
      target,
      galaxy: galaxyName,
      tags: [],
      summary: { files: 1, groups: 0 },
      generation: 'current',
    }),
  );
  bindWorldNodeRequests(app, target, { generation: async () => current.generation });
  const read = vi.fn<(...args: Parameters<Docs>) => Promise<void>>(
    async ({ nodeId, generatedAt }, send) => {
      if (generatedAt !== node.generatedAt) throw new Error('Обновите граф.');
      send({ type: 'done', nodeId, markdown: galaxyName, cached: true });
    },
  );
  const plan = vi.fn(async (): Promise<DeepNodePlan> => ({
    root,
    nodes: [],
    links: [],
    version: 'v',
    limitations: [],
  }));
  const disconnect = vi.fn();
  let finish: () => void = () => {};
  const deep: Docs['deep'] = async ({ nodeId }, send, signal) => {
    send({ type: 'stage', stage: 'reading', step: 1, total: 2, note: galaxyName });
    await new Promise<void>((resolve) => {
      finish = resolve;
      signal?.addEventListener(
        'abort',
        () => {
          disconnect();
          resolve();
        },
        { once: true },
      );
    });
    send({ type: 'stopped', nodeId, markdown: 'Собранный материал', cached: false, tokens: 1 });
  };
  const stop = vi.fn(() => {
    finish();
    return true;
  });
  registerNodeRoutes(app, Object.assign(read, { plan, deep, stop }));
  return {
    entry: { galaxyName, url: await listen(app) },
    current,
    target,
    disconnect,
    read,
    plan,
    stop,
  };
}
async function world(...members: WorldMember[]) {
  const app = express();
  app.use(express.json());
  registerWorldNodeRoutes(
    app,
    new Map(members.map((m) => [m.galaxyName, m])),
    worldClient('test', 1, 2000),
  );
  const url = await listen(app);
  return (
    name: string,
    path = '',
    body: object = node,
    generation = 'current',
    signal: AbortSignal = AbortSignal.timeout(3000),
  ) =>
    fetch(
      url +
        '/api/node-research' +
        path +
        '?' +
        new URLSearchParams({ galaxyName: name, generation }),
      {
        signal,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      },
    );
}
it('запрашивает статью и план только у выбранного участника при одинаковых id и generatedAt', async () => {
  const a = await member('A'),
    b = await member('Б');
  const post = await world(a.entry, b.entry);
  expect(await (await post('Б')).text()).toContain('"markdown":"Б"');
  expect(b.read).toHaveBeenCalledOnce();
  expect(a.read).not.toHaveBeenCalled();
  expect(await (await post('A', '/deep/plan')).json()).toMatchObject({ root });
  expect(a.plan).toHaveBeenCalledOnce();
  expect(b.plan).not.toHaveBeenCalled();
  expect((await post('A', '/deep/plan', { ...node, url: b.entry.url })).status).toBe(400);
});
it('отклоняет неизвестную галактику, подмену участника и смену поколения до входа в разбор', async () => {
  const a = await member('A');
  const post = await world(a.entry, { ...a.entry, galaxyName: 'wrong' });
  expect((await post('missing')).status).toBe(404);
  expect((await post('wrong')).status).toBe(503);
  expect((await post('A', '', node, 'old')).status).toBe(409);
  a.current.generation = 'replaced';
  expect((await post('A')).status).toBe(409);
  expect(a.read).not.toHaveBeenCalled();
  a.current.generation = 'current';
  expect(await (await post('A', '', { ...node, generatedAt: 'old' })).text()).toContain(
    'Обновите граф',
  );
});
it('при concurrency=1 доставляет прогресс до завершения, останавливает разбор и отдаёт частичный текст', async () => {
  const a = await member('A'),
    b = await member('Б');
  const post = await world(a.entry, b.entry);
  const stream = await post('Б', '/deep', run);
  const reader = stream.body!.getReader();
  const decoder = new TextDecoder();
  expect(decoder.decode((await reader.read()).value)).toContain('"note":"Б"');
  b.current.generation = 'replaced';
  expect(await (await post('Б', '/deep/stop', { runId: run.runId })).json()).toEqual({
    stopped: true,
  });
  expect(b.stop).toHaveBeenCalledWith(run.runId);
  expect(a.stop).not.toHaveBeenCalled();
  expect(decoder.decode((await reader.read()).value)).toContain('Собранный материал');
  expect((await reader.read()).done).toBe(true);
});
it('при уходе с графа отключает поток целевого сервиса и освобождает очередь', async () => {
  const a = await member('A');
  const post = await world(a.entry);
  const controller = new AbortController();
  const stream = await post('A', '/deep', run, 'current', controller.signal);
  await stream.body!.getReader().read();
  controller.abort();
  await vi.waitFor(() => expect(a.disconnect).toHaveBeenCalledOnce());
  expect(await (await post('A')).text()).toContain('"markdown":"A"');
});
