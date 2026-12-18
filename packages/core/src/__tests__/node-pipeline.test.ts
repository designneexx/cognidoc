import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { NodeGraphSettings } from '@cognidoc/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthorRole, loadConfig } from '../config';
import type { Provider, CompletionRequest } from '../llm/provider';
import type { Documentation } from '../system/emit/documentation';
import { createInMemoryCache } from '../system/io/fsCache';
import { createInMemoryOutputSink } from '../system/io/fsOutputSink';
import { createInMemoryStorage } from '../system/io/fsStorage';
import { stubFromShape } from '../system/io/json';
import { conduct } from '../system/orchestration/conductor';
import { inspectNodeGraphConfig } from '../system/orchestration/generation';
import { makeProject } from './fixture';

vi.mock('../system/io/logger', () => ({
  configureProgress: vi.fn(),
  endPhases: vi.fn(),
  info: vi.fn(),
  phase: vi.fn(),
  step: vi.fn(),
  warn: vi.fn(),
  itemDone: vi.fn(),
  itemFailed: vi.fn(),
  itemStarted: vi.fn(),
  setUnits: vi.fn(),
}));

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanup.splice(0)) fn();
});

function fixture(files: Record<string, string>, reply?: (r: CompletionRequest) => unknown) {
  const { rootDir, cleanup: remove } = makeProject(files);
  cleanup.push(remove);
  const calls: CompletionRequest[] = [];
  const provider: Provider = {
    async complete(request) {
      calls.push(request);
      const value =
        reply?.(request) ??
        (request.role === AuthorRole.Engineer
          ? { significance: 'standalone', description: 'Разбор ' + request.label, questions: [] }
          : stubFromShape(request.shape, request.role));
      return {
        text: typeof value === 'string' ? value : JSON.stringify(value),
        model: 'mock',
        finishReason: 'stop',
      };
    },
  };
  const ports = {
    cache: createInMemoryCache(),
    storage: createInMemoryStorage(),
    output: createInMemoryOutputSink(),
  };
  async function run(
    options: NodeGraphSettings = {},
    overrides: Parameters<typeof loadConfig>[0] = {},
  ) {
    calls.length = 0;
    const config = loadConfig(
      { nodeGraph: true, concurrency: 1, ...overrides },
      { nodeGraph: options },
    );
    const result = await conduct(rootDir, { ...config, provider }, ports);
    const doc = JSON.parse(ports.output.documentation!.content) as Documentation;
    return { doc, graph: doc.nodeGraph!, result };
  }
  return { rootDir, ports, calls, run };
}

describe('узловой режим в conductor', () => {
  it('без флага настройки не влияют на старый конвейер и идентичность', async () => {
    const { rootDir, ports } = fixture({ 'app.ts': 'export const PORT = 1;' });
    const config = loadConfig(
      { mode: 'fast', dryRun: true },
      { nodeGraph: { projectId: 'ignored' } },
    );
    expect(config).toEqual(loadConfig({ mode: 'fast', dryRun: true }));
    await conduct(rootDir, config, ports);
    const old = JSON.parse(ports.output.documentation!.content);
    expect(old.nodeGraph).toBeUndefined();
    expect(old.generation.nodeGraph).toBeUndefined();
    expect(old.generation.rulesVersion).not.toBe(inspectNodeGraphConfig({}).rulesVersion);
  });

  it('даёт Инженеру отдельные сущности и структурный контекст, публикует выбор и может сохранить все описания', async () => {
    const { calls, run } = fixture(
      {
        'app.ts':
          'export const PORT = 3200;\nfunction hidden(){return 5;}\nexport function serve(){return PORT;}',
      },
      (r) =>
        r.role === AuthorRole.Engineer && r.label?.includes(' / hidden / ')
          ? { significance: 'omit', description: '', questions: [] }
          : undefined,
    );
    const { doc, graph } = await run({ projectId: 'api' }, { mode: 'fast' });
    expect(doc.generation).toMatchObject({
      nodeGraph: true,
      mode: 'fast',
      ...inspectNodeGraphConfig({ nodeGraph: { projectId: 'api' } }, 'fast'),
    });
    const engineers = calls.filter((c) => c.role === AuthorRole.Engineer);
    expect(engineers).toHaveLength(3);
    const serve = engineers.find((r) => r.label?.includes(' / serve / '))!;
    expect(serve.user).toContain('PORT');
    expect(serve.user).not.toContain('hidden');
    expect(graph.nodes.some((n) => n.name === 'hidden')).toBe(true);
    expect(doc.pages['app.ts'].nodes.map((n) => n.name)).toEqual(['PORT', 'serve']);
    expect(doc.pages['app.ts'].nodes[1].dependencies[0].name).toBe('PORT');
    const all = await run({ documentAll: true });
    expect(all.doc.pages['app.ts'].nodes.map((n) => n.name)).toContain('hidden');
    const compact = await run({ retainStructure: false });
    expect(compact.graph.nodes.some((n) => n.name === 'hidden')).toBe(false);
    const ids = new Set(compact.graph.nodes.map((n) => n.id));
    expect(compact.graph.explicit.every((e) => ids.has(e.from) && (!e.to || ids.has(e.to)))).toBe(
      true,
    );
  });

  it('сохраняет ответы неповреждённых узлов, инвалидирует изменённую зависимость и настройки', async () => {
    const original =
      'export const RATE = 10;\nexport function bill(){return RATE;}\nexport function independent(){return 12;}';
    const { rootDir, calls, run } = fixture({ 'lib.ts': original });
    await run();
    const second = await run();
    expect(second.result.usage.cacheHits).toBeGreaterThanOrEqual(3);
    expect(calls.filter((c) => c.role === AuthorRole.Engineer)).toHaveLength(0);
    writeFileSync(join(rootDir, 'lib.ts'), original.replace('10', '20'));
    await run();
    const names = calls.filter((c) => c.role === AuthorRole.Engineer).map((r) => r.label);
    expect(names).toHaveLength(2);
    expect(names.join(' ')).toContain('bill');
    expect(names.join(' ')).not.toContain('independent');
    await run({ documentAll: true });
    expect(calls.filter((c) => c.role === AuthorRole.Engineer)).toHaveLength(3);
  });

  it('при отсутствии грамматики разбирает фрагмент моделью, а при исчерпании бюджета сохраняет границы', async () => {
    const { run, calls } = fixture({ 'guide.widget': '# Setup\nconnect service\n# Notes\nend' });
    const { graph } = await run();
    expect(
      calls.some((r) => r.role === AuthorRole.Engineer && r.user.includes('connect service')),
    ).toBe(true);
    expect(graph.documentation[0].source).toBe('model');
    const limited = await run({}, { tokenBudget: 1 });
    expect(calls).toHaveLength(0);
    expect(limited.doc.generation?.complete).toBe(false);
    expect(limited.graph.limitations.join(' ')).toContain('бюджет');
  });

  it('проверяет ответы по показанным строкам и завершает повтор вопроса без новых доказательств', async () => {
    const q = { question: 'Откуда берётся quota?', candidates: ['quota'] };
    const { run, calls } = fixture(
      { 'a.ts': 'export function start(){ return 0; }', 'b.ts': 'export const quota = 10;' },
      (r) => {
        if (r.role === AuthorRole.Engineer && r.label?.includes('start'))
          return {
            significance: 'standalone',
            description: 'Вход',
            questions: [q, q, { ...q, question: '  ОТКУДА берётся quota  ' }],
          };
        if (r.role === AuthorRole.Resolver)
          return {
            answers: [
              {
                question: q.question,
                answered: true,
                scope: 'project',
                answer: 'quota равна 10.',
                evidence: [{ relPath: 'b.ts', fromLine: 1, toLine: 1 }],
              },
            ],
            questions: [q],
          };
        if (r.role === AuthorRole.Critic) return { supported: true, reason: 'Видно присвоение.' };
      },
    );
    const { graph } = await run({ maxDepth: 10, maxIterations: 25 });
    expect(calls.filter((c) => c.role === AuthorRole.Resolver)).toHaveLength(1);
    const doc = graph.documentation.find((d) => d.description === 'Вход')!;
    expect(doc.answers?.[0].sources).toEqual([graph.nodes.find((n) => n.name === 'quota')!.id]);
    expect(doc.questions).toEqual([]);
    const bounded = await run({ maxDepth: 0 });
    expect(calls.some((c) => c.role === AuthorRole.Resolver)).toBe(false);
    expect(bounded.graph.documentation.find((d) => d.description === 'Вход')!.questions).toEqual([
      q.question,
    ]);
  });

  it('не принимает ссылки вне выдачи и не продолжает неудачное исследование по кругу', async () => {
    const { run, calls } = fixture(
      {
        'a.ts': 'export function first(){}',
        'b.ts': 'export const second = 2;',
        'c.ts': 'export const third = 3;',
      },
      (r) => {
        if (r.role === AuthorRole.Engineer && r.label?.includes('first'))
          return {
            significance: 'standalone',
            description: 'Вход',
            questions: [{ question: 'Что задаёт second?', candidates: ['second'] }],
          };
        if (r.role === AuthorRole.Resolver)
          return {
            answers: [
              {
                question: 'Что задаёт second?',
                answered: true,
                scope: 'project',
                answer: 'Свойство',
                evidence: [{ relPath: 'c.ts', fromLine: 1, toLine: 1 }],
              },
            ],
            questions: [{ question: 'Где third?', candidates: ['third'] }],
          };
      },
    );
    const { graph } = await run({ maxDepth: 5, maxIterations: 15 });
    expect(calls.filter((c) => c.role === AuthorRole.Resolver)).toHaveLength(1);
    expect(graph.documentation[0].answers).toBeUndefined();
    expect(graph.documentation[0].questions).toContain('Что задаёт second?');
  });

  it('позволяет модели предложить связь и ограничивает число итераций при появлении новых данных', async () => {
    const { run, calls } = fixture(
      {
        'a.ts': 'export function enter(){}',
        'b.ts': 'export const bridge = 2;',
        'c.ts': 'export const handler = 3;',
      },
      (r) => {
        if (r.role === AuthorRole.Engineer && r.label?.includes('enter'))
          return {
            significance: 'standalone',
            description: 'Вход',
            questions: [{ question: 'Где bridge?', candidates: ['bridge'] }],
          };
        if (r.role === AuthorRole.Resolver) {
          const to = r.user.match(/\/ ([0-9a-f]{16})\) ---/)?.[1];
          return {
            answers: [],
            questions: [{ question: 'Где handler?', candidates: ['handler'] }],
            proposals: [
              {
                to,
                type: 'novel',
                detail: 'Проверить адресное соглашение',
                fromLine: 1,
                toLine: 1,
              },
              { to: 'invented', type: 'queue', detail: 'Чужая ссылка', fromLine: 1, toLine: 1 },
            ],
          };
        }
        if (r.role === AuthorRole.Critic)
          return { assessment: 'supported', reason: 'Основание для гипотезы' };
      },
    );
    const initial = await run({ maxDepth: 8, maxIterations: 1 });
    expect(calls.filter((c) => c.role === AuthorRole.Resolver)).toHaveLength(1);
    expect(initial.graph.hypotheses).toMatchObject([{ type: 'unknown', status: 'supported' }]);
    expect(initial.graph.hypotheses[0].confidence).toBeLessThanOrEqual(0.25);
    expect(initial.graph.documentation[0].questions).toContain('Где handler?');
    const deep = await run({ maxDepth: 8, maxIterations: 2 });
    expect(calls.filter((c) => c.role === AuthorRole.Resolver)).toHaveLength(2);
    expect(deep.graph.hypotheses).toHaveLength(2);
  });

  it('объединяет описания из конца большого проекта в полный обзор, оставляя детали в контексте', async () => {
    const files = Object.fromEntries(
      Array.from({ length: 29 }, (_, i) => [
        'part' + String(i).padStart(2, '0') + '.ts',
        'export const PART' + i + ' = ' + i + ';',
      ]),
    );
    const { run, calls } = fixture(
      { ...files, 'service.ts': 'class Service { start(){} }' },
      (r) =>
        r.role === AuthorRole.Engineer && r.label?.includes(' / start / ')
          ? { significance: 'context', description: 'Запускает службу', questions: [] }
          : undefined,
    );
    const { graph } = await run();
    const merged = calls
      .filter((c) => c.role === AuthorRole.Synthesist)
      .map((r) => r.user)
      .join(' ');
    expect(merged).toContain('PART28');
    expect(merged).toContain('Запускает службу');
    expect(graph.documentation.find((d) => d.description === 'Запускает службу')?.contextOf).toBe(
      graph.nodes.find((n) => n.name === 'Service')?.id,
    );
  });

  it('отсекает только опровергнутые гипотезы, сохраняет причину и проверяет основания Критиком', async () => {
    const { run, calls, ports } = fixture(
      {
        'client.ts': "export function call(){ fetch('/a'); fetch('/b'); }",
        'api.ts': "app.get('/a', handler);\napp.get('/b', handler);",
      },
      (r) =>
        r.role === AuthorRole.Critic
          ? {
              assessment: r.user.includes('/a"') ? 'refuted' : 'insufficient_evidence',
              reason: 'Проверка адреса',
            }
          : undefined,
    );
    const { graph, doc } = await run();
    const reviews = calls.filter((c) => c.role === AuthorRole.Critic);
    expect(reviews.length).toBeGreaterThan(0);
    expect(reviews[0].user).toContain('"ceiling"');
    expect(doc.overview).toContain('Гипотезы о взаимодействии');
    expect(doc.overview).toContain('недостаточно данных');
    expect(doc.overview).not.toContain('`/a`');
    expect(graph.hypotheses.some((e) => e.status === 'refuted')).toBe(false);
    expect(graph.hypotheses.some((e) => e.status === 'insufficient_evidence')).toBe(true);
    expect(
      JSON.stringify(ports.output.trace.find((t) => t.phase === '09-node-verification')),
    ).toContain('refuted');
  });
});
