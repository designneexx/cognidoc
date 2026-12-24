import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { workspaceRootId } from '@cognidoc/apply';
import type { AtomicNode, NodeEvidence, NodeGraph } from '@cognidoc/contracts';
import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RawDocumentation } from '../corpus/types';
import type { Wiki } from '../wiki';
import { edgesOf } from '../world/graph';
import { collectFacts, type GraphFacts } from '../world/graphFacts';
import { memberRoutes } from '../world/member';
import { worldRoutes } from '../world/routes';

const universe = 'rail';
const signal = new AbortController().signal;
const servers: Server[] = [];
const roots: string[] = [];
async function listen(app: express.Express) {
  const server = app.listen(0, '127.0.0.1');
  servers.push(server);
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Нет порта');
  return 'http://127.0.0.1:' + address.port;
}
afterEach(async () => {
  for (const server of servers) {
    server.closeAllConnections();
    server.close();
  }
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function node(id: string, props: Partial<AtomicNode> = {}): AtomicNode {
  return {
    id,
    name: id,
    projectId: 'local',
    kind: 'function',
    relPath: 'index.ts',
    hash: 'a',
    incomplete: false,
    fromLine: 1,
    toLine: 77,
    declaration: 'declaration must not leak',
    ...props,
  };
}
function graph(): NodeGraph {
  return {
    version: 1,
    projectId: 'local',
    nodes: [
      node('file', { kind: 'файл', codeLines: 42 }),
      node('function', { codeLines: 35 }),
      node('inner', { codeLines: 28 }),
      node('other', {
        projectId: 'remote',
        external: true,
        relPath: 'outside.ts',
        codeLines: 10000,
        kind: 'файл',
      }),
    ],
    hypotheses: [],
    documentation: [],
    limitations: [],
    explicit: [],
  };
}
function doc(): RawDocumentation {
  return {
    project: 'member',
    pages: { 'index.ts': { relPath: 'index.ts', externals: [] } },
    nodeGraph: graph(),
  };
}
async function fixture(galaxyName: string, d = doc()): Promise<GraphFacts> {
  return {
    ...(await collectFacts(d, signal)),
    generation: '1',
    tags: [],
    target: { galaxyName, projectId: galaxyName, universe, rootId: 'a'.repeat(64) },
  };
}
function httpDetail(method: string, detail = 'GET /tickets'): NodeEvidence {
  return {
    projectId: 'local',
    nodeId: 'function',
    relPath: 'index.ts',
    method,
    fromLine: 3,
    toLine: 3,
    detail,
    origin: 'test',
    reliability: 'strong',
    direction: 'support',
    excerpt: '/tickets',
  };
}

describe('связи участников мировой вселенной', () => {
  it('ограничивает число образцов уже у участника, сохраняя разные назначения', async () => {
    const d = doc();
    for (let i = 1; i <= 500; i++)
      d.nodeGraph!.explicit.push({
        from: 'file',
        kind: 'imports',
        status: 'external',
        reference: '@team/booking/part' + i,
        line: i,
      });
    d.nodeGraph!.explicit.push(
      {
        from: 'file',
        kind: 'imports',
        status: 'external',
        reference: '@team/booking/types',
        line: 501,
        typeOnly: true,
      },
      { from: 'file', kind: 'imports', status: 'external', reference: '@team/orders', line: 502 },
    );
    const source = await fixture('host', d);
    expect(source.evidence).toHaveLength(6);
    expect(source.evidence.at(-2)).toMatchObject({
      reference: '@team/booking/types',
      typeOnly: true,
    });
    expect(source.evidence.at(-1)).toMatchObject({ reference: '@team/orders' });
  });
  it('считает по одному файловому объёму, не суммирует вложенные диапазоны и внешние узлы', async () => {
    const d = doc();
    expect(await collectFacts(d, signal)).toMatchObject({
      nodes: 2,
      files: 1,
      ownLines: 42,
      estimated: false,
      hasGraph: true,
    });
    d.nodeGraph!.nodes.push(node('legacy', { kind: 'file', relPath: 'legacy.ts', toLine: 38 }));
    expect(await collectFacts(d, signal)).toMatchObject({
      files: 2,
      ownLines: 80,
      estimated: true,
    });
    delete d.nodeGraph;
    d.pages['index.ts']!.nodes = [
      {
        name: 'x',
        kind: 'function',
        description: 'x',
        relPath: 'index.ts',
        fromLine: 3,
        toLine: 12,
      },
    ];
    expect(await collectFacts(d, signal)).toMatchObject({
      files: 1,
      nodes: 1,
      ownLines: 12,
      estimated: true,
      hasGraph: false,
    });
  });
  it('использует имя всего пакета и точную область npm, отличает смешанный импорт от type-only', async () => {
    const d = doc();
    d.nodeGraph!.explicit.push(
      {
        kind: 'imports',
        from: 'file',
        line: 1,
        status: 'external',
        reference: '@team/orders/contracts',
        bindings: [{ imported: 'Cart', local: 'Cart', typeOnly: true, status: 'external' }],
      },
      {
        kind: 'imports',
        from: 'file',
        line: 2,
        status: 'external',
        reference: '@team/orders',
        bindings: [
          { imported: 'Cart', local: 'Cart', typeOnly: true, status: 'external' },
          { imported: 'add', local: 'add', status: 'external' },
        ],
      },
      { kind: 'imports', from: 'file', line: 3, status: 'resolved', reference: 'other' },
      { kind: 'imports', from: 'other', line: 4, status: 'external', reference: 'other' },
      { kind: 'imports', from: 'file', line: 5, status: 'external', reference: './orders' },
    );
    d.pages['index.ts']!.externals = [
      '@team/orders/contracts',
      '@other/orders',
      'another/orders',
      'self',
      '../../orders',
      'orders-sub',
      'http://other',
    ];
    d.pages['index.ts']!.purpose = 'other calls orders via REST';
    const source = await fixture('self', d);
    const service = await fixture('checkout');
    service.packages = ['@team/orders'];
    const rows = [source, service, await fixture('orders'), await fixture('other')];
    expect(edgesOf(rows)).toEqual([
      {
        from: 'self',
        to: 'checkout',
        evidence: [
          {
            kind: 'import',
            reference: '@team/orders/contracts',
            path: 'index.ts',
            nodeId: 'file',
            line: 1,
            typeOnly: true,
          },
          {
            kind: 'import',
            reference: '@team/orders',
            path: 'index.ts',
            nodeId: 'file',
            line: 2,
            typeOnly: false,
          },
        ],
      },
    ]);
    rows.at(-1)!.packages = ['@team/orders'];
    expect(edgesOf(rows)).toEqual([]);
  });
  it('сопоставляет сильные сигналы HTTP только при единственном обработчике точного метода и пути', async () => {
    const caller = doc(),
      server = doc();
    caller.nodeGraph!.interfaces = [httpDetail('http.call')];
    server.nodeGraph!.interfaces = [
      httpDetail('http.handler'),
      { ...httpDetail('http.handler'), direction: 'contradict' },
    ];
    const source = await fixture('app', caller);
    const sink = await fixture('tickets', server);
    expect(edgesOf([source, sink])).toMatchObject([
      {
        from: 'app',
        to: 'tickets',
        evidence: [{ kind: 'http', reference: 'GET /tickets', nodeId: 'function' }],
      },
    ]);
    expect(edgesOf([source, sink, await fixture('copy', server)])).toEqual([]);
    server.nodeGraph!.interfaces = [
      httpDetail('http.handler', 'POST /tickets'),
      { ...httpDetail('http.handler'), reliability: 'weak' },
    ];
    expect(edgesOf([source, await fixture('wrongMethod', server)])).toEqual([]);
  });
});

async function participant(name: string, source: string, manifest: object) {
  const root = await mkdtemp(join(tmpdir(), 'cognidoc-world-graph-'));
  roots.push(root);
  const files = { 'index.ts': source, 'package.json': JSON.stringify(manifest) };
  const fileFingerprints: Record<string, string> = {};
  for (const [path, text] of Object.entries(files)) {
    await writeFile(join(root, path), text);
    fileFingerprints[path] = createHash('sha256').update(text).digest('hex');
  }
  const data = doc();
  data.rootDir = root;
  data.generation = {
    mode: 'fast',
    nodeGraph: true,
    complete: true,
    dryRun: false,
    sourceFingerprint: 's',
    configFingerprint: 'c',
    rulesVersion: 'v',
    fileFingerprints,
  };
  data.nodeGraph!.explicit.push({
    kind: 'calls',
    line: 1,
    from: 'function',
    status: 'unresolved',
    reference: name === 'app' ? 'fetch' : 'server.listen',
  });
  let generation = 'first';
  const documentation = vi.fn(async () => ({ generation, content: JSON.stringify(data) }));
  const index = { generation: async () => generation, documentation };
  const app = express();
  const target = {
    rootId: await workspaceRootId(root),
    universe,
    galaxyName: name,
    projectId: name,
  };
  memberRoutes(app, { index: () => index } as unknown as Wiki, target, ['api']);
  return {
    entry: { galaxyName: name, url: await listen(app) },
    documentation,
    async change() {
      await writeFile(join(root, 'index.ts'), source + '// другая версия');
      generation = 'changed';
    },
  };
}

it('HTTP-обзор использует снимок каждого корня, сверяет хеши и кэширует только текущее поколение', async () => {
  const source = await participant(
    'app',
    "const response = await fetch(process.env.API || 'http://127.0.0.1:7714/api/order?email=private-data', {\n method: 'POST'\n});",
    {
      dependencies: { '@team/checkout': 'file:../checkout' },
      private: true,
      token: 'private-data',
    },
  );
  const service = await participant(
    'booking',
    "server.listen(port);\nconst port = Number(process.env.PORT || 7714);\nif (req.method === 'POST' && req.url === '/api/order') {}",
    { name: '@team/checkout' },
  );
  const central = express();
  worldRoutes(
    central,
    universe,
    [source.entry, service.entry, { galaxyName: 'wrong', url: service.entry.url }],
    {},
    2,
  );
  const endpoint = (await listen(central)) + '/api/world/graph';
  const read = async () => await (await fetch(endpoint)).json();
  const [first, second] = await Promise.all([read(), read()]);
  expect(first).toMatchObject({
    universe,
    partial: true,
    failures: [{ galaxyName: 'wrong' }],
    galaxies: [
      { galaxyName: 'app', tags: ['api'], generation: 'first', ownLines: 42, nodes: 2 },
      { galaxyName: 'booking', hasGraph: true },
      { galaxyName: 'wrong' },
    ],
    edges: [
      {
        from: 'app',
        to: 'booking',
        evidence: [
          {
            kind: 'http',
            reference: 'POST /api/order',
            path: 'index.ts',
            line: 1,
            nodeId: 'function',
          },
          { kind: 'package', reference: '@team/checkout', path: 'package.json' },
        ],
      },
    ],
  });
  expect(second).toEqual(first);
  expect(source.documentation).toHaveBeenCalledTimes(1);
  expect(service.documentation).toHaveBeenCalledTimes(1);
  const summary = await (await fetch(source.entry.url + '/api/world/member/graph')).text();
  expect(summary).not.toMatch(/private-data|file:\.\.|declaration must not leak|http:\/\//u);
  await source.change();
  expect(await read()).toMatchObject({
    galaxies: [{ generation: 'changed' }, { generation: 'first' }, { galaxyName: 'wrong' }],
    edges: [{ from: 'app', to: 'booking', evidence: [{ kind: 'package' }] }],
  });
  expect(source.documentation).toHaveBeenCalledTimes(2);
});
