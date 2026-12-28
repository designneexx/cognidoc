import type { AtomicNode } from '@cognidoc/contracts';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { planDeepNode, runDeepNode, stopDeepNode } from '../ask/deepNode';
import { researchNode } from '../ask/nodeResearch';
import { NodeResearchPanel } from '../components/NodeResearchPanel';

afterEach(() => vi.unstubAllGlobals());
const scope = { galaxyName: 'Моя галактика', generation: 'test:123+v' };
const target = { nodeId: 'read', generatedAt: 'now' };
it('все четыре запроса используют выбранную галактику и поколение без изменения локального тела', async () => {
  const plan = {
    root: { id: target.nodeId },
    version: 'abc',
    nodes: [],
    links: [],
    limitations: [],
  };
  const done = { type: 'done', nodeId: 'read', markdown: 'Документ', tokens: 0, cached: false };
  const frame = 'data: ' + JSON.stringify(done) + '\n\n';
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(new Response(frame))
    .mockResolvedValueOnce(Response.json(plan))
    .mockResolvedValueOnce(new Response(frame))
    .mockResolvedValueOnce(Response.json({ stopped: true }));
  vi.stubGlobal('fetch', fetch);
  const signal = new AbortController().signal;
  const run = { ...target, selected: [], runId: 'run', version: 'abc' };
  await researchNode({ ...target, ...scope }, signal, vi.fn(), vi.fn());
  await planDeepNode({ ...target, ...scope }, signal);
  await runDeepNode({ ...run, ...scope }, signal, vi.fn());
  await stopDeepNode(run.runId, signal, scope);
  expect(
    fetch.mock.calls.map(([url, init]) => {
      const { pathname, searchParams } = new URL(url, 'http://localhost');
      expect(Object.fromEntries(searchParams)).toEqual(scope);
      return [pathname, JSON.parse(init.body)];
    }),
  ).toEqual([
    ['/api/node-research', target],
    ['/api/node-research/deep/plan', target],
    ['/api/node-research/deep', run],
    ['/api/node-research/deep/stop', { runId: run.runId }],
  ]);
});
it('ссылка из статьи указывает на файл и строку в той же галактике', () => {
  const node: AtomicNode = {
    id: 'read',
    name: 'read',
    kind: 'функция',
    projectId: 'x',
    relPath: 'src/read.ts',
    declaration: 'function read()',
    fromLine: 2,
    toLine: 3,
    hash: 'abc',
    incomplete: false,
  };
  const html = renderToStaticMarkup(
    <MemoryRouter>
      <NodeResearchPanel node={node} generatedAt="now" galaxyName="app" onBack={() => {}} />
    </MemoryRouter>,
  );
  expect(html).toContain('/galaxy/app?file=src%2Fread.ts&amp;line=2');
  expect(html).toContain('generatedAt=now&amp;galaxyName=app');
});
