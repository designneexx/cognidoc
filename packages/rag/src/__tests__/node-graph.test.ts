import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AtomicNode, NodeHypothesis } from '@cognidoc/contracts';
import { inspectNodeGraphConfig } from '@cognidoc/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createResearchControl } from '../chat/control';
import { renderSectionMaterial } from '../chat/stages/sections';
import { writeSingle } from '../chat/stages/write';
import { createState } from '../chat/state';
import { loadRagConfig } from '../config';
import { toPages } from '../corpus/load';
import { documentNodes } from '../corpus/nodeGraph';
import type { RawDocumentation } from '../corpus/types';
import type { DocIndex } from '../index-store';
import { toIndexedDocuments } from '../index-store/documents';
import { createMemoryResearchStore } from '../index-store/research-store';
import type { CompleteParams, Llm } from '../llm';
import { createExplorer } from '../research/explore';
import { buildCorpusMap } from '../retrieve/map';
import { createWiki } from '../wiki';

const roots: string[] = [];
const config = loadRagConfig({ contextTokens: 32768, contextCharBudget: 60000 });
const sources = {
  'client.ts': "export function loadInvoice() { return fetch('/invoice'); }",
  'handler.py': "def invoice(): return 'ok'",
};
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const question = 'Как loadInvoice обращается к обработчику?';
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function fixture(): RawDocumentation {
  const nodes: AtomicNode[] = Object.entries(sources).map(([relPath, declaration], index) => ({
    name: index ? 'invoice' : 'loadInvoice',
    id: index ? 'receiver' : 'sender',
    projectId: 'billing',
    relPath,
    kind: 'function',
    fromLine: 1,
    toLine: 1,
    declaration,
    hash: hash(declaration),
    incomplete: false,
  }));
  const edge: NodeHypothesis = {
    id: 'api',
    from: 'sender',
    to: 'receiver',
    type: 'http',
    status: 'insufficient_evidence',
    confidence: 0.52,
    reasons: ['Версия API неизвестна'],
    detail: 'РеестрСчетов',
    evidence: [
      {
        projectId: 'billing',
        nodeId: 'receiver',
        relPath: 'handler.py',
        fromLine: 1,
        toLine: 1,
        method: 'route',
        direction: 'contradict',
        origin: 'router',
        reliability: 'strong',
        detail: 'Метод не совпал',
        excerpt: sources['handler.py'],
      },
    ],
    verdict: { status: 'insufficient_evidence', checkedBy: 'critic', reason: 'Нет регистрации' },
  };
  const documentation = nodes.map((node) => ({
    id: node.id,
    description: 'Описание ' + node.name,
    significance: 'standalone' as const,
    source: 'model' as const,
    sources: node.id === 'sender' ? ['sender', 'receiver'] : [node.id],
    questions: [],
    answers:
      node.id === 'sender'
        ? [{ question: 'Какой маршрут?', answer: 'Сверить обработчик', sources: ['receiver'] }]
        : [],
  }));
  return {
    project: 'billing',
    generatedAt: '2026-01-01T00:00:00.000Z',
    generation: {
      ...inspectNodeGraphConfig({}, 'fast'),
      sourceFingerprint: 'fixture',
      fileFingerprints: Object.fromEntries(nodes.map((node) => [node.relPath, node.hash])),
      mode: 'fast',
      complete: false,
      nodeGraph: true,
      dryRun: false,
    },
    pages: Object.fromEntries(
      nodes.map((node, index) => [
        node.relPath,
        {
          relPath: node.relPath,
          nodes: [{ ...node, description: documentation[index]!.description }],
        },
      ]),
    ),
    nodeGraph: {
      version: 1,
      projectId: 'billing',
      documentation,
      limitations: ['Не все маршруты доступны'],
      nodes: [
        ...nodes,
        { ...nodes[0]!, id: 'private', name: 'undocumented' },
        { ...nodes[1]!, id: 'foreign', projectId: 'remote', external: true },
      ],
      explicit: [
        {
          from: 'sender',
          kind: 'calls',
          status: 'ambiguous',
          line: 1,
          reference: 'resolve',
          candidates: ['private', 'receiver'],
        },
      ],
      hypotheses: [
        edge,
        { ...edge, id: 'rejected', detail: 'ОтвергнутаяСвязь', status: 'refuted' },
        { ...edge, id: 'foreign-api', to: 'foreign', detail: 'ВнешнийКонтракт', evidence: [] },
      ],
    },
  };
}

async function prepare() {
  const rootDir = await mkdtemp(join(tmpdir(), 'rag-node-graph-'));
  roots.push(rootDir);
  await Promise.all(
    Object.entries(sources).map(([path, text]) => writeFile(join(rootDir, path), text)),
  );
  const initial = fixture();
  const store = createMemoryResearchStore();
  const prompts: string[] = [];
  async function ask(read: string[]) {
    prompts.length = 0;
    const llm: Llm = {
      complete: async (request) => {
        prompts.push(request.messages.at(-1)!.content);
        return JSON.stringify({
          read: prompts.length === 1 ? read : [],
          enough: prompts.length > 1,
        });
      },
      completeFull: vi.fn(),
      stream: vi.fn(),
    };
    return createExplorer({ rootDir, settings: {}, store, initial })({
      question,
      llm,
      config,
      control: createResearchControl(),
      emit: vi.fn(),
    });
  }
  return { rootDir, initial, store, prompts, ask };
}

describe('документационный граф в Вики', () => {
  it('держит тестовые сценарии отдельно от рабочих потребителей и ограничивает их число', () => {
    const doc = fixture();
    const graph = doc.nodeGraph!;
    const test = { ...graph.nodes[0]!, id: 'test', test: true, relPath: 'client.test.ts' };
    graph.nodes.push(test);
    graph.documentation[0]!.contextLimited = true;
    graph.explicit.push({
      from: 'test',
      to: 'sender',
      kind: 'calls',
      status: 'resolved',
      line: 1,
      reference: 'loadInvoice',
    });
    graph.testLinks = Array.from({ length: 9 }, (_, i) => ({
      testId: 'test',
      productionId: 'sender',
      relPath: test.relPath,
      fromLine: 1,
      toLine: 1,
      method: i ? 'имя' : 'AST calls',
      confidence: i ? 0.1 : 0.9,
      title: 'Проверка ' + i,
      reliability: i ? 'weak' : 'strong',
    }));
    const sender = documentNodes(doc)!.get('sender')!;
    const notes = sender.notes.filter((item) => item.paths.includes(test.relPath));
    expect(notes).toHaveLength(3);
    expect(notes[0]!.text).toContain('обращение в тесте');
    expect(notes[1]!.text).toContain('возможная связь с тестом');
    expect(notes.some((n) => n.text.includes('calls →'))).toBe(false);
    expect(sender.description.text).toContain('частичный контекст');
  });

  it('индексирует постоянный адрес, спорные свидетельства и альтернативы, оставляя гипотезы вне графа вызовов', () => {
    const pages = toPages(fixture(), '.');
    const document = toIndexedDocuments('billing', pages).find(
      (item) => item.metadata.nodeId === 'sender',
    )!;
    expect(document.text).toContain('РеестрСчетов');
    expect(document.text).toContain('Гипотеза http [insufficient_evidence, confidence=0.52');
    expect(document.text).toContain('против billing::handler.py:1');
    expect(document.text).toContain('цель не подтверждена, ambiguous');
    expect(document.text).not.toContain('ОтвергнутаяСвязь');
    expect(buildCorpusMap(pages).linksOf('client.ts')).toEqual([
      expect.objectContaining({ kind: 'boundary', path: 'handler.py', weight: 0.52 }),
    ]);
  });

  it('использует граф при выборе и в конечном запросе, не затирая страницы файловым кэшем', async () => {
    const { rootDir, initial, ask, prompts, store } = await prepare();
    const result = await ask(Object.keys(sources));
    expect(prompts[0]).toContain('ПОДСКАЗКИ МАРШРУТОВ');
    expect(prompts[0]).toContain('РеестрСчетов');
    expect(result.paths).toEqual(Object.keys(sources));
    expect(result.source.pages[0]?.nodes.map((node) => node.id)).toEqual(['sender']);
    const streamed: CompleteParams[] = [];
    const llm: Llm = {
      complete: vi.fn(),
      completeFull: vi.fn(),
      stream: async (request) => {
        streamed.push(request);
        return { text: 'Готово', stop: 'stop' };
      },
    };
    await writeSingle({
      state: createState({ question, ask: question, normalised: false, maxSectionPages: 2 }),
      source: result.source,
      pages: result.source.pages,
      inventory: result.paths.join('\n'),
      history: [],
      config,
      llm,
      allSelected: true,
      emit: vi.fn(),
    });
    const body = streamed[0]!.messages.at(-1)!.content;
    expect(body).toContain('неполная генерация');
    expect(body).toContain('Метод не совпал');
    expect(body).toContain('Сверить обработчик');
    expect(body).toContain('critic — Нет регистрации');
    expect(body).not.toContain('ОтвергнутаяСвязь');
    const section = renderSectionMaterial(result.source.pages, 7000, config).text;
    expect(section).toContain('Сверить обработчик');
    expect(section).toContain(sources['client.ts']);
    expect(section).toContain('Метод не совпал');
    const published = { content: JSON.stringify(initial), generation: 'ready' };
    const index = { documentation: async () => published } as unknown as DocIndex;
    const wiki = await createWiki(rootDir, { index, research: store, coreSettings: {}, llm });
    expect(await wiki.documentation()).toEqual(published);
    expect(JSON.stringify(await store.getFile('client.ts'))).not.toContain('РеестрСчетов');
  });

  it('не принимает данные нечитанного или изменённого источника и отличает внешний проект с тем же путём', async () => {
    const { rootDir, ask } = await prepare();
    const first = await ask(['client.ts']);
    const page = first.source.pages[0]!;
    expect(page.text).toContain('Историческое описание');
    expect(page.nodes).toEqual([]);
    expect(page.text).toContain('Внешний или недоступный источник');
    expect(page.text).toContain('remote::handler.py');
    expect(page.text).not.toContain('РеестрСчетов');
    expect(page.text).not.toContain('Сверить обработчик');
    await writeFile(join(rootDir, 'handler.py'), "def tax(): return 'new'");
    const changed = await ask(Object.keys(sources));
    expect(changed.source.pages[0]!.text).not.toContain('Описание loadInvoice');
    expect(changed.source.pages[0]!.text).not.toContain('РеестрСчетов');
    expect(changed.source.pages[0]!.text).not.toContain('Сверить обработчик');
    expect(changed.source.pages[1]!.text).not.toContain('Описание invoice');
    expect(changed.source.pages[1]!.raw).toContain('def tax');
    expect(buildCorpusMap(changed.source.pages).linksOf('client.ts')).toEqual([]);
  });

  it.each([{ dryRun: true }, { configFingerprint: 'old' }, { rulesVersion: 'old' }])(
    'не передаёт модели пробную или несовместимую узловую документацию %j',
    async (overrides) => {
      const { initial, ask, prompts } = await prepare();
      Object.assign(initial.generation!, overrides);
      const result = await ask(Object.keys(sources));
      expect(prompts.join('\n')).not.toContain('РеестрСчетов');
      expect(result.source.pages[0]!.text).not.toContain('РеестрСчетов');
    },
  );
});
