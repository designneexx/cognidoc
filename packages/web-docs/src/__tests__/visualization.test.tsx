import type { AtomicNode, NodeGraph } from '@cognidoc/contracts';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { appendStage, researchNode, type ResearchStage } from '../ask/nodeResearch';
import { NodeResearchPanel } from '../components/NodeResearchPanel';
import { openItem, projectTree, searchProject, trail } from '../components/projectGraphModel';
import { ProjectExplorer } from '../components/Visualization';
import type { Documentation } from '../docs/doc';

const path = 'packages/data/lib/process.py';
const target: AtomicNode = {
  id: 'method-1',
  name: 'read',
  kind: 'метод',
  projectId: 'example',
  relPath: path,
  owner: 'Service',
  declaration: 'def read(self)',
  fromLine: 2,
  toLine: 5,
  hash: 'abc',
  incomplete: false,
};
function file(relPath: string): AtomicNode {
  return { ...target, owner: undefined, kind: 'файл', name: relPath, id: relPath, relPath };
}
const graph: NodeGraph = {
  projectId: 'example',
  version: 1,
  nodes: [
    file('LICENSE'),
    file('packages/data/pyproject.toml'),
    file(path),
    file('packages/data/addon/Cargo.toml'),
    file('packages/data/addon/lib.rs'),
    target,
    { ...target, id: 'method-2', fromLine: 20, toLine: 23, role: 'aggregate' },
    { ...target, id: 'excluded', role: 'excluded' },
    { ...target, id: 'remote', external: true },
    { ...target, id: 'other-project', projectId: 'external' },
  ],
  explicit: [
    {
      from: 'method-1',
      to: 'method-2',
      kind: 'calls',
      line: 4,
      reference: 'read',
      status: 'resolved',
    },
    {
      from: 'method-2',
      to: 'method-1',
      kind: 'uses',
      line: 9,
      reference: 'read',
      status: 'ambiguous',
    },
    {
      from: path,
      to: 'method-1',
      kind: 'contains',
      line: 2,
      reference: 'read',
      status: 'resolved',
    },
    {
      from: path,
      to: 'packages/data/addon/lib.rs',
      kind: 'imports',
      line: 1,
      reference: 'addon',
      status: 'resolved',
    },
  ],
  documentation: [
    {
      id: 'method-1',
      description: 'Краткая карточка',
      source: 'model',
      significance: 'standalone',
      questions: [],
      sources: [],
    },
  ],
  hypotheses: [],
  limitations: [],
};
const generatedAt = '2026-12-17T18:43:15.875Z';
const doc = { project: 'example', generatedAt, pages: {}, nodeGraph: graph } as Documentation & {
  nodeGraph: NodeGraph;
};
describe('визуализация узлового снимка', () => {
  it('отображает текстовую навигацию и поиск независимо от ленивой загрузки WebGL', () => {
    const html = renderToStaticMarkup(<ProjectExplorer doc={doc} />);
    expect(html).toContain('Поиск по галактике');
    expect(html).toContain('Корень галактики');
    expect(html).toContain('packages/data/addon');
    expect(html).toContain('Файлов 5 · узлов 2');
    expect(html).not.toContain('/page/');
  });
  it('сопоставляет файлы ближайшему манифесту, оставляет корень и различает одноимённых соседей', () => {
    const tree = projectTree(doc);
    const [root, pkg, addon] = tree.root.children;
    expect(root?.children.map((n) => n.path)).toEqual(['LICENSE']);
    expect(addon?.children.map((n) => n.path)).toEqual([
      'packages/data/addon/Cargo.toml',
      'packages/data/addon/lib.rs',
    ]);
    expect(pkg?.dependencies).toEqual(new Set([addon!.id]));
    expect(openItem(pkg!).selected).toBeUndefined();
    const fileItem = searchProject(tree.entries, 'data\\lib\\process.py')[0]!;
    expect(fileItem.kind).toBe('file');
    expect(openItem(fileItem).selected).toBeUndefined();
    const [a, b] = searchProject(tree.entries, 'service.READ');
    expect([a?.entity?.id, b?.entity?.id]).toEqual(['method-1', 'method-2']);
    expect(a?.dependencies).toEqual(new Set([b!.id]));
    expect(b?.dependencies.size).toBe(0);
    expect(openItem(b!).selected?.entity?.id).toBe('method-2');
    expect(trail(openItem(a!).level).map((n) => n.label)).toEqual([
      'example',
      'data',
      'process.py',
    ]);
  });
  it('сразу показывает запуск и адрес узла, не подменяет итог кратким описанием', () => {
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <NodeResearchPanel node={target} generatedAt={generatedAt} onBack={() => {}} />
      </MemoryRouter>,
    );
    expect(html).toContain('Запускаю исследование');
    expect(html).toContain('Service.read');
    expect(html).toContain(
      '/anomalies?nodeId=method-1&amp;generatedAt=' + encodeURIComponent(generatedAt),
    );
    expect(html).toContain(path);
    expect(html).toContain('progress');
    expect(html).not.toContain('Краткая карточка');
  });
});

const request = { nodeId: target.id, generatedAt };
const stage = { type: 'stage', stage: 'critic', note: 'Критик проверяет связи', step: 3, total: 6 };
const done = {
  type: 'done',
  nodeId: target.id,
  markdown: '# Service.read\nПодробный разбор',
  cached: true,
};
function response(...frames: object[]) {
  const bytes = new TextEncoder().encode(
    ': keep-alive\r\n\r\n' + frames.map((e) => 'data: ' + JSON.stringify(e)).join('\r\n\r\n'),
  );
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < bytes.length; i += 5) controller.enqueue(bytes.slice(i, i + 5));
        controller.close();
      },
    }),
  );
}
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
describe('поток исследования узла', () => {
  it('при обрыве подключается к тому же узлу, убирает повторы и получает документ из базы', async () => {
    vi.useFakeTimers();
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(response(stage))
      .mockResolvedValueOnce(response(stage, done));
    vi.stubGlobal('fetch', fetch);
    const reconnect = vi.fn();
    let history: ResearchStage[] = [];
    const result = researchNode(
      request,
      new AbortController().signal,
      (e) => {
        history = appendStage(history, e);
      },
      reconnect,
    );
    await vi.runAllTimersAsync();
    expect(await result).toEqual({ cached: true, markdown: done.markdown });
    expect(reconnect).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledTimes(2);
    for (const [url, init] of fetch.mock.calls) {
      expect(url).toBe('/api/node-research');
      expect(init.method).toBe('POST');
      expect(JSON.parse(init.body)).toEqual(request);
    }
    expect(history.map((e) => e.note)).toEqual([stage.note]);
  });
  it.each([
    [{ type: 'error', message: 'Устаревший граф' }, 'Устаревший граф'],
    [{ ...done, nodeId: 'other' }, 'выбранного узла'],
    [{ ...done, markdown: ' ' }, 'выбранного узла'],
  ] as const)('не публикует ошибку, чужой или пустой документ', async (event, message) => {
    const fetch = vi.fn().mockResolvedValueOnce(response(event));
    vi.stubGlobal('fetch', fetch);
    await expect(
      researchNode(request, new AbortController().signal, vi.fn(), vi.fn()),
    ).rejects.toThrow(message);
    expect(fetch).toHaveBeenCalledOnce();
  });
  it('игнорирует запоздалые кадры при переключении на другой узел', async () => {
    const controller = new AbortController();
    const notify = vi.fn();
    const reconnect = vi.fn();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response(stage, done)));
    const result = researchNode(request, controller.signal, notify, reconnect);
    controller.abort();
    await expect(result).rejects.toMatchObject({ name: 'AbortError' });
    expect(notify).not.toHaveBeenCalled();
    expect(reconnect).not.toHaveBeenCalled();
  });
});
