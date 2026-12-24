import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  contextInputTokens,
  estimateContextMessagesTokens,
  type AtomicNode,
  type NodeHypothesis,
} from '@cognidoc/contracts';
import { inspectNodeGraphConfig } from '@cognidoc/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createResearchControl } from '../chat/control';
import type { ChatEvent } from '../chat/events';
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

const coreSettings = { models: { fast: 'test' } };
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
      ...inspectNodeGraphConfig(coreSettings, 'fast'),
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
    return createExplorer({ rootDir, settings: coreSettings, store, initial })({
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
  it('использует объём файла из снимка только при совпадении отпечатка', async () => {
    const { rootDir, initial, ask } = await prepare();
    const graph = initial.nodeGraph!;
    const file = { ...graph.nodes[0]!, id: 'file', kind: 'файл', codeLines: 3 };
    graph.nodes.push(file, { ...file, id: 'other', projectId: 'other', codeLines: 99 });
    expect((await ask(['client.ts'])).source.pages[0]?.codeLines).toBe(3);
    await writeFile(join(rootDir, 'client.ts'), '// Удалено\n');
    expect((await ask(['client.ts'])).source.pages[0]?.codeLines).toBe(0);
  });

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
    const wiki = await createWiki(rootDir, { index, research: store, coreSettings, llm });
    expect(await wiki.documentation()).toEqual(published);
    expect(await store.listFiles()).toEqual([]);
  });

  it('выбирает строки большого plan.ts из узлового снимка без повторного анализа файла при 32K', async () => {
    const { rootDir, initial, store } = await prepare();
    const path = 'plan.ts';
    const raw = await readFile(new URL('../planner/plan.ts', import.meta.url), 'utf8');
    const lines = raw.split(/\r?\n/);
    const fromLine =
      lines.findIndex((line) => line.startsWith('export async function buildPlan(')) + 1;
    expect(fromLine).toBeGreaterThan(0);
    const end = lines.indexOf('}', fromLine) + 1;
    expect(end).toBeGreaterThan(fromLine + 200);
    await writeFile(join(rootDir, path), raw);
    const node: AtomicNode = {
      ...initial.nodeGraph!.nodes[0]!,
      name: 'buildPlan',
      id: 'planner',
      relPath: path,
      fromLine,
      toLine: end,
      declaration: lines[fromLine - 1]!,
      hash: hash(lines.slice(fromLine - 1, end).join('\n')),
    };
    initial.nodeGraph!.nodes.push(node);
    initial.nodeGraph!.documentation.push({
      id: node.id,
      source: 'model',
      description: 'Проверенная карточка планировщика',
      sources: [node.id],
      significance: 'standalone',
      questions: [],
    });
    initial.generation!.fileFingerprints![path] = hash(raw);
    initial.pages[path] = {
      relPath: path,
      nodes: [{ ...node, description: 'Проверенная карточка планировщика' }],
    };
    const events: ChatEvent[] = [];
    const steps = [
      { read: [path], analyse: [path] },
      { read: ['client.ts'], analyse: ['./plan.ts'] },
      { enough: true },
    ];
    const messages: CompleteParams['messages'][] = [];
    const core = {
      complete: vi.fn().mockRejectedValue(new Error('Unexpected full-file analysis')),
    };
    const result = await createExplorer({
      initial,
      rootDir,
      store,
      settings: { ...coreSettings, llm: core },
    })({
      question: 'Что делает buildPlan?',
      config,
      control: createResearchControl(),
      emit: (event) => events.push(event),
      llm: {
        complete: async (params) => {
          messages.push(params.messages);
          return JSON.stringify(steps.shift());
        },
        completeFull: vi.fn(),
        stream: vi.fn(),
      },
    });
    for (const request of messages) {
      expect(estimateContextMessagesTokens(request)).toBeLessThanOrEqual(contextInputTokens(32768));
    }
    expect(messages[1]?.at(-1)?.content).toContain('Проверенная карточка планировщика');
    expect(messages[1]?.at(-1)?.content).toContain(
      `ВЫБРАННЫЙ ФРАГМЕНТ plan.ts:${fromLine}–${fromLine + 99}`,
    );
    expect(result.source.research?.excerpts).toEqual([
      expect.objectContaining({
        path,
        fromLine,
        toLine: fromLine + 99,
        text: expect.stringContaining('export async function buildPlan('),
      }),
      expect.objectContaining({ path, fromLine: end - 99, toLine: end }),
    ]);
    expect(result.source.pages[0]?.nodeEvidence).toBe(true);
    expect(core.complete).not.toHaveBeenCalled();
    expect(result.source.pages[0]?.raw).toBe(raw);
    expect(events.filter((e) => e.type === 'reading' && e.path === path)).toHaveLength(1);
    expect(events.filter((e) => e.type === 'stage' && e.note.startsWith('Анализирую'))).toEqual([]);
    expect(await store.listFiles()).toEqual([]);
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

  it('не использует адреса устаревшего графа и сохраняет inspect текущего исходника без файловых авторов', async () => {
    const { rootDir, initial, store } = await prepare();
    const path = 'client.ts';
    const raw = '// moved\nexport function currentInvoice() { return 73; }';
    await writeFile(join(rootDir, path), raw);
    const steps = [
      { analyse: [path] },
      { analyse: [path], inspect: [{ path, fromLine: 2, toLine: 2 }] },
      { enough: true },
    ];
    const core = {
      complete: vi.fn().mockRejectedValue(new Error('Unexpected full-file analysis')),
    };
    const events: ChatEvent[] = [];
    const result = await createExplorer({
      initial,
      rootDir,
      store,
      settings: { ...coreSettings, llm: core },
    })({
      question,
      config,
      control: createResearchControl(),
      emit: (event) => events.push(event),
      llm: {
        complete: async () => JSON.stringify(steps.shift()),
        completeFull: vi.fn(),
        stream: vi.fn(),
      },
    });
    expect(result.source.pages[0]?.text).not.toContain('Описание loadInvoice');
    expect(result.source.pages[0]?.raw).toBe(raw);
    expect(result.source.research?.excerpts).toEqual([
      expect.objectContaining({
        path,
        fromLine: 2,
        toLine: 2,
        text: expect.stringContaining('return 73'),
      }),
    ]);
    expect(core.complete).not.toHaveBeenCalled();
    expect(events.filter((e) => e.type === 'reading')).toHaveLength(1);
    expect(
      events.filter((e) => e.type === 'stage' && e.note.includes('нет актуальных адресов')),
    ).toHaveLength(1);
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
