import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { NodeGraphSettings } from '@cognidoc/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthorRole, loadConfig } from '../config';
import { assertFitsWindow } from '../llm/contextWindow';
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
const settings = { contextTokens: 32768, responseFormat: 'json' } as const;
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
      { ...settings, nodeGraph: options },
    );
    const result = await conduct(rootDir, { ...config, provider }, ports);
    const doc = JSON.parse(ports.output.documentation!.content) as Documentation;
    return { doc, graph: doc.nodeGraph!, result };
  }
  return { rootDir, ports, calls, run };
}

describe('узловой режим в conductor', () => {
  it('сохраняет публичный контракт в файле деклараций и пропускает технические детали', async () => {
    const { run, calls } = fixture({
      'api.d.ts': 'export interface PublicApi { send(data:string): void }\ntype Internal = string;',
    });
    const { graph } = await run();
    expect(graph.nodes.find((n) => n.name === 'PublicApi')?.role).toBe('primary');
    expect(graph.nodes.find((n) => n.name === 'Internal')?.role).toBe('excluded');
    expect(calls.filter((c) => c.role === AuthorRole.Engineer)).toHaveLength(1);
  });

  it('в fast уточняет один адресный вопрос и явно сохраняет остальные', async () => {
    const open = 'Что произошло во внешней системе?';
    const question = 'Какой предел у quota?';
    const { run, calls } = fixture(
      {
        'app.ts': 'export function charge(){ return 0 }',
        'limits.ts': 'export const quota = 42;',
      },
      (r) => {
        if (r.role === AuthorRole.Engineer && r.label?.includes(' / charge / '))
          return {
            significance: 'standalone',
            description: 'Списывает.',
            questions: [
              { question: open, candidates: [] },
              { question, candidates: ['quota'] },
            ],
          };
        if (r.role === AuthorRole.Resolver)
          return {
            answers: [
              {
                question,
                answered: true,
                scope: 'project',
                answer: 'Предел 42.',
                evidence: [{ relPath: 'limits.ts', fromLine: 1, toLine: 1 }],
              },
            ],
          };
        if (r.role === AuthorRole.Critic) return { supported: true, reason: 'Указано явно.' };
      },
    );
    const { graph } = await run({}, { mode: 'fast' });
    expect(calls.filter((r) => r.role === AuthorRole.Critic)).toHaveLength(1);
    const prompt = calls.find((r) => r.role === AuthorRole.Resolver)!.user;
    expect(prompt).toContain(question);
    expect(prompt).not.toContain(open);
    const doc = graph.documentation.find((d) => d.description.startsWith('Списывает.'))!;
    expect(doc.description).toContain('Предел 42.');
    expect(doc.questions).toEqual([open]);
  });

  it('не принимает маршрут встроенного теста за интерфейс модуля', async () => {
    const { run, calls } = fixture({
      'client.ts': [
        "import {it, expect} from 'vitest';",
        "export function endpoint(){return '/api';}",
        "it('smoke', () => {",
        "  fetch('/only-in-test');",
        "  expect(endpoint()).toBe('/api');",
        '});',
      ].join('\n'),
    });
    const { graph } = await run();
    const jobs = calls.filter((r) => r.role === AuthorRole.Engineer);
    expect(jobs).toHaveLength(1);
    expect(jobs[0].label).toContain(' / endpoint / ');
    expect(graph.nodes.some((n) => n.test)).toBe(true);
    expect(graph.interfaces).toEqual([]);
    expect(graph.hypotheses).toEqual([]);
  });

  it('сохраняет структурный проект из теста и импорта без вызова Инженера', async () => {
    const { run, calls } = fixture({
      'entry.ts': "import './other';",
      'smoke.test.ts': "it('start', () => { expect(2).toBe(2); });",
    });
    const { graph, result } = await run();
    expect(graph.documentation).toEqual([]);
    expect(graph.explicit.some((edge) => edge.kind === 'imports')).toBe(true);
    expect(graph.nodes.every((n) => n.role === 'context')).toBe(true);
    expect(graph.limitations.join(' ')).toContain('Нет узлов');
    expect(result.generation.complete).toBe(true);
    expect(calls.some((r) => r.role === AuthorRole.Engineer)).toBe(false);
  });

  it('показывает делегирование следующей зависимости и соблюдает maxDepth', async () => {
    const { run, calls } = fixture(
      {
        'app.ts': [
          'export function endpoint(){ return dispatchOrder(); }',
          'function dispatchOrder(){ return charge(); }',
          'function charge(){ return 100; }',
        ].join('\n'),
      },
      (r) =>
        r.role === AuthorRole.Engineer && r.label?.includes(' / charge / ')
          ? { significance: 'standalone', description: 'Сумма платежа — 100.', questions: [] }
          : undefined,
    );
    const prompt = () =>
      calls.find((r) => r.role === AuthorRole.Engineer && r.label?.includes(' / endpoint / '))!
        .user;
    await run();
    expect(prompt()).toContain('Второй шаг зависимости — dispatchOrder вызывает charge');
    expect(prompt()).toContain('Сумма платежа — 100.');
    await run({ maxDepth: 0 });
    expect(prompt()).not.toContain('Второй шаг зависимости');
    expect(prompt()).not.toContain('Сумма платежа — 100.');
  });

  it('отбирает узлы до вызова и сохраняет импорты, членов типа, ключ протокола и адреса тестов', async () => {
    const tests = [
      "import {describe,it,expect} from 'vitest';",
      "import { execute as invoke } from './index';",
      "describe('протокол', () => {",
      "  it('создаёт заявку', () => {",
      '    const id = invoke(123);',
      "    expect(id).toEqual('ok');",
      '  });',
      "  it('служебный', () => {",
      '    // unrelated-test-body' + 'z'.repeat(15000),
      "    fetch('/test-only');",
      '  });',
      '});',
    ].join('\n');
    const { run, calls, ports, rootDir } = fixture({
      'api.ts': [
        "const ROUTE = '/billing';",
        'const suffix = 7;',
        'export type Request = { id: number; name: string; };',
        'export function send(id:number){ return fetch(ROUTE, {body: String(id + suffix)}); }',
      ].join('\n'),
      'index.ts': "export {send as execute} from './api';",
      'empty.ts': '',
      'api.test.ts': tests,
      'settings.json': '{"auth":{"ttl":60,"debug":false},"errors":{"fatal":1}}',
    });
    const { graph, doc, result } = await run({}, { mode: 'fast' });
    const find = (name: string) => graph.nodes.find((n) => n.name === name)!;
    const engineers = () => calls.filter((c) => c.role === AuthorRole.Engineer);
    const metrics = () =>
      ports.output.trace.filter((t) => t.phase === '14-node-metrics').at(-1)!.payload;
    const roles = graph.nodes.map((n) => n.role);
    expect(new Set(roles)).toEqual(new Set(['primary', 'context', 'aggregate', 'excluded']));
    expect(find('ROUTE').role).toBe('primary');
    expect(find('id')).toMatchObject({ role: 'aggregate', aggregateOf: find('Request').id });
    expect(graph.nodes.filter((n) => n.test).every((n) => n.role === 'context')).toBe(true);
    expect(
      graph.explicit.some(
        (e) => e.kind === 'exports' && e.reference === 'execute' && e.to === find('send').id,
      ),
    ).toBe(true);
    expect(
      graph.explicit.some((e) =>
        e.bindings?.some((b) => b.local === 'invoke' && b.to === find('send').id),
      ),
    ).toBe(true);
    expect(graph.hypotheses.some((e) => e.detail.includes('/test-only'))).toBe(false);
    expect(engineers().length).toBe(roles.filter((r) => r === 'primary').length);
    expect(engineers().filter((c) => c.label?.includes('settings.json'))).toHaveLength(1);
    expect(engineers().some((c) => /index\.ts|api\.test\.ts/.test(c.label!))).toBe(false);
    const request = engineers().find((c) => c.label?.includes(' / send / '))!;
    expect(request.user).toContain('создаёт заявку');
    expect(request.user).toContain("expect(id).toEqual('ok')");
    expect(request.user).not.toMatch(/unrelated-test-body|Потребитель \(calls\)/);
    expect(doc.pages['api.ts'].nodes.find((n) => n.name === 'send')!.dependents).toEqual([]);
    expect(graph.testLinks).toContainEqual(
      expect.objectContaining({
        productionId: find('send').id,
        reliability: 'strong',
        method: 'AST calls',
      }),
    );
    const total = engineers().length;
    expect(metrics()).toMatchObject({
      discovered: graph.nodes.length,
      counts: { primary: total },
      llmNodes: total,
      tests: { files: 1, cases: 2, strong: 1 },
      calls: result.usage.calls,
      retries: 0,
      stages: { research: { calls: total } },
      context: { prepared: total },
    });
    await run({}, { mode: 'fast' });
    expect(engineers()).toHaveLength(0);
    expect(metrics()).toMatchObject({ llmNodes: 0, cachedNodes: total });
    writeFileSync(
      join(rootDir, 'api.test.ts'),
      tests.replace("toEqual('ok')", "toEqual('changed')"),
    );
    await run({}, { mode: 'fast' });
    expect(engineers().find((r) => r.label?.includes(' / send / '))!.user).toContain(
      "toEqual('changed')",
    );
    const { graph: compact } = await run({ retainStructure: false });
    const ids = new Set(compact.nodes.map((n) => n.id));
    expect(compact.testLinks!.every((l) => ids.has(l.testId) && ids.has(l.productionId))).toBe(
      true,
    );
    expect(
      compact.explicit.every((e) => e.bindings?.every((b) => !b.to || ids.has(b.to)) ?? true),
    ).toBe(true);
  });

  it('ограничивает выборку из множества потребителей и сохраняет цикл и сильное ребро', async () => {
    const { run, calls, ports } = fixture({
      'service.ts':
        "import {accept} from './consumers';\nexport function read(x:number){return accept(x);}",
      'consumers.ts': [
        "import {read} from './service';",
        'export function accept(x:number){return x+1}',
        ...Array.from(
          { length: 80 },
          (_, i) => 'function caller' + i + '(){return read(' + i + ');}',
        ),
        'function persist(){\n const row=read(123);\n accept(row);\n}',
      ].join('\n'),
    });
    const { graph } = await run({}, { mode: 'fast' });
    const read = graph.nodes.find((n) => n.name === 'read')!;
    const request = calls.find(
      (r) => r.role === AuthorRole.Engineer && r.label?.includes(' / read / '),
    )!;
    expect(request.user).toContain('подтверждённых потребителей 81');
    expect(request.user).toContain('участвует в цикле');
    expect(request.user).toContain('Потребитель (calls) persist');
    expect(request.user).toContain('accept(row)');
    expect(request.user).toContain('Зависимость (calls) accept');
    expect(request.user.match(/Потребитель \(calls\)/g)).toHaveLength(2);
    expect(request.user).not.toContain('caller79');
    expect(graph.documentation.find((d) => d.id === read.id)?.contextLimited).toBe(true);
    const report = ports.output.trace.find((e) => e.phase === '14-node-metrics')!.payload as {
      context: { maxChars: number; incomplete: number };
    };
    expect(report.context.maxChars).toBeLessThanOrEqual(5200);
    expect(report.context.incomplete).toBeGreaterThanOrEqual(1);
    assertFitsWindow({ ...request, contextTokens: 32768 });
  });

  it('не приписывает вызов по заголовку теста и не пересылает тестовый модуль Разрешителю', async () => {
    const { run, calls } = fixture(
      {
        'prod.ts': 'export function normalize(){return 1}',
        'other.test.ts': "it('normalize',()=>{expect(1).toBe(1);});",
      },
      (r) =>
        r.role === AuthorRole.Engineer
          ? {
              significance: 'standalone',
              description: 'Возвращает единицу.',
              questions: [{ question: 'Как проходит тест?', candidates: ['other.test.ts'] }],
            }
          : undefined,
    );
    const { graph } = await run();
    expect(graph.testLinks).toMatchObject([{ reliability: 'weak', confidence: 0.1 }]);
    expect(calls.find((c) => c.role === AuthorRole.Engineer)!.user).toContain(
      'гипотеза, связь не доказана',
    );
    expect(calls.some((c) => c.role === AuthorRole.Resolver)).toBe(false);
    expect(graph.documentation).toHaveLength(1);
    expect(graph.documentation[0].questions).toContain('Как проходит тест?');
  });

  it('отделяет структурный fast по core.nodeGraph.enabled от явного --node-graph', async () => {
    const { rootDir, ports } = fixture({ 'app.ts': 'export const PORT = 1;' });
    const options = { projectId: 'demo' };
    const configured = { nodeGraph: { ...options, enabled: true } };
    const flags = { mode: 'fast', dryRun: true } as const;
    const config = loadConfig(flags, configured);
    const explicit = loadConfig({ ...flags, nodeGraph: true }, { nodeGraph: options });
    expect(explicit.structuralOnly).toBeUndefined();
    expect(config).toEqual({ ...explicit, structuralOnly: true });
    expect(loadConfig({}, configured).structuralOnly).toBeUndefined();
    expect(loadConfig({ nodeGraph: false }, configured).nodeGraph).toBe(false);
    expect(loadConfig({ nodeGraph: true }, { nodeGraph: { enabled: false } }).nodeGraph).toBe(true);
    await conduct(rootDir, config, ports);
    const document = JSON.parse(ports.output.documentation!.content) as Documentation;
    expect(document.generation).toMatchObject({
      mode: 'fast',
      nodeGraph: true,
      structuralOnly: true,
      dryRun: true,
    });
    expect(document.generation).toMatchObject(inspectNodeGraphConfig(configured, 'fast'));
    expect(document.nodeGraph?.nodes.some((node) => node.name === 'PORT')).toBe(true);
  });

  it('строит структурный fast с обзором, карточками, тестами и гипотезами без вызова модели по узлам', async () => {
    const { run, calls, ports } = fixture({
      'package.json': JSON.stringify({
        name: '@shop/client',
        description: 'Клиент заказов',
        scripts: { start: 'private-command' },
        auth: { token: 'private-value' },
      }),
      'README.md': '# Заказы\nИнструкция',
      'client.ts': [
        "export function send(){ return fetch('/orders') }",
        'export function checkout(){ return send() }',
        ...Array.from({ length: 30 }, (_, i) => `export const FLAG_${i} = ${i};`),
      ].join('\n'),
      'api.ts': "app.get('/orders', handler);",
      'client.test.ts': [
        "import {it, expect} from 'vitest';",
        "import {checkout} from './client';",
        "it('заказ', () => { expect(checkout()).toBeDefined() });",
      ].join('\n'),
    });
    const { graph, doc } = await run({ enabled: true }, { mode: 'fast', nodeGraph: undefined });
    expect(doc.generation).toMatchObject({
      mode: 'fast',
      nodeGraph: true,
      structuralOnly: true,
      dryRun: false,
      complete: true,
      ...inspectNodeGraphConfig({ ...settings, nodeGraph: { enabled: true } }, 'fast'),
    });
    expect(calls.map((c) => c.role)).toEqual([
      AuthorRole.Architect,
      AuthorRole.Architect,
      AuthorRole.Methodologist,
      AuthorRole.Writer,
    ]);
    expect(graph.documentation.length).toBeGreaterThan(24);
    expect(
      graph.documentation.every((item) => item.source === 'structure' && !item.questions.length),
    ).toBe(true);
    const card = (name: string) =>
      graph.documentation.find(
        (doc) => doc.id === graph.nodes.find((node) => node.name === name)?.id,
      )!;
    expect(card('checkout').description).toContain('Вызывает send');
    expect(card('checkout').sources).toContain(card('send').id);
    expect(card('send').description).toContain('Вызовы из checkout');
    expect(card('package.json').description).toContain('@shop/client — Клиент заказов');
    expect(card('package.json').description).toContain('scripts.start');
    expect(JSON.stringify([graph.documentation, calls])).not.toMatch(
      /private-command|private-value/,
    );
    expect(doc.pages['README.md'].nodes[0].description).toContain('Заказы');
    expect(
      doc.pages['client.ts'].nodes.find((n) => n.name === 'checkout')!.dependencies[0].name,
    ).toBe('send');
    expect(graph.testLinks).toContainEqual(
      expect.objectContaining({ productionId: card('checkout').id }),
    );
    expect(graph.hypotheses).toContainEqual(
      expect.objectContaining({ type: 'http', status: 'unverified' }),
    );
    expect(graph.hypotheses.every((h) => !h.verdict)).toBe(true);
    expect(doc.overview).toContain('Карточки составлены по структуре');
    expect(ports.output.trace.find((t) => t.phase === '14-node-metrics')?.payload).toMatchObject({
      structuralOnly: true,
      llmNodes: 0,
      cachedNodes: 0,
    });
  });

  it('без флага и enabled настройки не влияют на старый конвейер и идентичность', async () => {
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
      ...inspectNodeGraphConfig({ ...settings, nodeGraph: { projectId: 'api' } }, 'fast'),
    });
    const engineers = calls.filter((c) => c.role === AuthorRole.Engineer);
    expect(engineers).toHaveLength(2);
    expect(engineers.some((r) => r.label?.includes(' / hidden / '))).toBe(false);
    expect(graph.nodes.find((n) => n.name === 'hidden')?.role).toBe('aggregate');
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

  it.each(['fast', 'full'] as const)(
    'показывает всю цепочку использования synthesisByName в %s и сохраняет роль в публикации',
    async (mode) => {
      const actual = readFileSync(new URL('../system/emit/categories.ts', import.meta.url), 'utf8');
      const scenario =
        'При сборке категорий buildCategories передаёт карту в describeCategory для подстановки сводки и ограничений по имени возможности.';
      const { run, calls } = fixture(
        {
          'src/categories.ts': actual,
          'package.json': JSON.stringify({ name: 'docs', description: 'Сборщик документации' }),
        },
        (r) => {
          if (r.role !== AuthorRole.Engineer || !r.label?.includes(' / synthesisByName / ')) return;
          const nodeIds = ['buildCategories', 'describeCategory'].map(
            (name) => r.user.match(new RegExp(name + ' \\[([a-f0-9]+)\\]'))?.[1] ?? '',
          );
          return {
            significance: 'standalone',
            description: 'Индексирует сводки по имени группы.',
            scenario: { text: scenario, nodeIds },
            questions: [],
          };
        },
      );
      const { graph, doc } = await run({}, { mode, concurrency: 3 });
      const requests = calls.filter(
        (c) => c.role === AuthorRole.Engineer && c.label?.includes(' / synthesisByName / '),
      );
      expect(requests).toHaveLength(1);
      const request = requests[0];
      assertFitsWindow({ ...request, contextTokens: 32768 });
      expect(request.user).toContain('Сборщик документации');
      expect(request.user).toContain('Потребитель (calls) buildCategories');
      expect(request.user).toContain('const synthesis = synthesisByName(input);');
      expect(request.user).toContain(
        'describeCategory(capability, { ...input, nodes }, synthesis)',
      );
      expect(request.user).toContain('synthesis.get(capability.name)');
      expect(request.user).toContain('summary: text?.summary');
      expect(request.user).toContain('constraints: text?.constraints');
      expect(request.user).not.toContain('const orphans = nodes.filter');
      expect(request.user).not.toContain('const parentOf = new Map');
      const pageNode = doc.pages['src/categories.ts'].nodes.find(
        (n) => n.name === 'synthesisByName',
      )!;
      expect(pageNode.description).toContain(scenario);
      const entry = graph.documentation.find((d) => d.id === pageNode.id)!;
      expect(entry.description).toBe(pageNode.description);
      expect(graph.nodes.filter((n) => entry.sources.includes(n.id)).map((n) => n.name)).toEqual(
        expect.arrayContaining([
          'synthesisByName',
          'buildCategories',
          'describeCategory',
          'package.json',
          'CategoryInput',
        ]),
      );
      expect(pageNode.dependents[0].usages[0].text).toContain('synthesisByName(input)');
    },
  );

  it('сочетает результаты разбора потребителя и зависимости без повторного вызова автора и проверяет кэш на изменениях второго порядка', async () => {
    const sink = 'export function post(data:string){return sendToQueue(data)}';
    const { run, calls, rootDir } = fixture(
      {
        'calculation.ts':
          '/** Ограничение квоты */\nexport function clamp(v:number){return Math.min(v, 100)}',
        'bridge.ts':
          "import {clamp} from './calculation';\nexport function format(v:number){return String(clamp(v))}",
        'entry.ts':
          "import {format} from './bridge';\nimport {post} from './output';\nexport function submit(){\n const msg=format(123);\n post(msg);\n}",
        'output.ts': sink,
        'unrelated.ts': 'export function unrelated(){}',
      },
      (r) => {
        if (r.role !== AuthorRole.Engineer) return;
        const description = r.label?.includes(' / clamp / ')
          ? 'Удерживает квоту в пределах лимита'
          : r.label?.includes(' / submit / ')
            ? 'Готовит и отправляет задание'
            : undefined;
        if (description) return { significance: 'standalone', description, questions: [] };
      },
    );
    const find = () =>
      calls.filter((c) => c.role === AuthorRole.Engineer && c.label?.includes(' / format / '));
    await run({}, { concurrency: 4 });
    expect(find()).toHaveLength(1);
    const { user } = find()[0];
    expect(user).toContain('Готовит и отправляет задание');
    expect(user).toContain('Удерживает квоту в пределах лимита');
    expect(user).toContain('Ограничение квоты');
    expect(user).toContain('post(msg)');
    expect(user).toContain('sendToQueue');
    expect(user).not.toContain('unrelated');
    await run({}, { concurrency: 1 });
    expect(find()).toHaveLength(0);
    writeFileSync(join(rootDir, 'output.ts'), sink.replace('sendToQueue', 'writeReceipt'));
    await run();
    expect(find()).toHaveLength(1);
    expect(find()[0].user).toContain('writeReceipt');
    expect(
      calls.some((c) => c.role === AuthorRole.Engineer && c.label?.includes(' / unrelated / ')),
    ).toBe(false);
  });

  it('показывает следующего потребителя обёртки и не пересылает тело крупного соседа', async () => {
    const { calls, run } = fixture({
      'lib.ts': [
        'function code(){ return 1 }',
        'function wrap(){ return code() }',
        'export function save(){',
        '  // unrelated-front' + 'x'.repeat(8000),
        '  const status=wrap()',
        '  db.update(status)',
        '  // unrelated-back' + 'y'.repeat(8000),
        '}',
      ].join('\n'),
    });
    await run({}, { mode: 'fast' });
    const request = calls.find(
      (r) => r.role === AuthorRole.Engineer && r.label?.includes(' / code / '),
    )!;
    expect(request.user).toContain('return code()');
    expect(request.user).toContain('save вызывает wrap');
    expect(request.user).toContain('db.update(status)');
    expect(request.user).not.toContain('unrelated-');
    expect(request.user.length).toBeLessThan(6000);
    assertFitsWindow({ ...request, contextTokens: 32768 });
  });

  it('не принимает придуманную роль у изолированного узла, оставляет неопределённость в карточке', async () => {
    const { run } = fixture({ 'only.ts': 'function code(){ return 1 }' }, (r) =>
      r.role === AuthorRole.Engineer
        ? {
            significance: 'standalone',
            description: 'Возвращает единицу.',
            scenario: { text: 'Обслуживает расчёт платежей.', nodeIds: ['invented'] },
            questions: [],
          }
        : undefined,
    );
    const { graph, doc } = await run();
    expect(graph.documentation[0].questions.join(' ')).toContain('подтверждения');
    expect(doc.pages['only.ts'].nodes[0].description).toBe('Возвращает единицу.');
    expect(JSON.stringify(graph)).not.toContain('платежей');
  });

  it('не принимает зависимость за подтверждение вызова извне', async () => {
    const { run } = fixture(
      { 'app.ts': 'const LIMIT = 4;\nexport function limit(){ return LIMIT; }' },
      (r) => {
        if (r.role !== AuthorRole.Engineer || !r.label?.includes(' / limit / ')) return;
        const id = r.user.match(/Зависимость \(uses\) LIMIT \[([a-f0-9]+)\]/)?.[1];
        return {
          significance: 'standalone',
          description: 'Читает LIMIT.',
          scenario: { text: 'Задаёт лимит запросов веб-сервера.', nodeIds: [id] },
          questions: [],
        };
      },
    );
    const { graph } = await run();
    const entry = graph.documentation.find((d) => d.description.startsWith('Читает LIMIT.'))!;
    expect(entry.description).toBe('Читает LIMIT.');
    expect(entry.sources).toContain(graph.nodes.find((n) => n.name === 'LIMIT')!.id);
    expect(entry.questions.join(' ')).toContain('подтверждения');
  });

  it('не выдаёт неоднозначный импорт и неразрешённый вызов за установленную зависимость', async () => {
    const { calls, run } = fixture({
      'main.ts': "import { run } from './util';\nexport function launch(){ run() }",
      'util.ts': 'export function run(){ return "secret-ts" }',
      'util.js': 'export function run(){ return "secret-js" }',
    });
    const { doc } = await run();
    const request = calls.find(
      (r) => r.role === AuthorRole.Engineer && r.label?.includes(' / launch / '),
    )!;
    expect(request.user).toContain('ambiguous');
    expect(request.user).toContain('unresolved');
    expect(request.user).not.toContain('Зависимость (calls)');
    expect(request.user).not.toContain('secret-');
    expect(doc.pages['main.ts'].nodes[0].dependencies).toEqual([]);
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
    const doc = graph.documentation.find((d) => d.description.startsWith('Вход'))!;
    expect(doc.description).toContain('quota равна 10.');
    expect(doc.sources).toContain(graph.nodes.find((n) => n.name === 'quota')!.id);
    expect(doc.answers?.[0].sources).toEqual([graph.nodes.find((n) => n.name === 'quota')!.id]);
    expect(doc.questions).toEqual([]);
    const bounded = await run({ maxDepth: 0 });
    expect(calls.some((c) => c.role === AuthorRole.Resolver)).toBe(false);
    expect(bounded.graph.documentation.find((d) => d.description === 'Вход')!.questions).toEqual([
      q.question,
    ]);
  });

  it('доисследует запрошенного потребителя около вызова в конце длинного тела', async () => {
    const question = 'Что происходит с загруженными строками?';
    const answer = 'persist передаёт загруженные строки в store.save.';
    const { calls, run } = fixture(
      {
        'lib.ts': 'export function load(){ return [1,2]; }',
        'client.ts': [
          "import {load} from './lib';",
          'export function persist(){',
          '  // unrelated-start' + 'x'.repeat(6000),
          '  const rows = load();',
          '  // processing' + 'y'.repeat(4000),
          '  // not-shown-between',
          '  store.save(rows);',
          '}',
          'function preview(){\n // other-caller-body\n return load();\n}',
        ].join('\n'),
      },
      (r) => {
        if (r.role === AuthorRole.Engineer && r.label?.includes(' / load / '))
          return {
            significance: 'standalone',
            description: 'Загружает строки.',
            questions: [{ question, candidates: ['persist'] }],
          };
        if (r.role === AuthorRole.Resolver)
          return {
            answers: [
              {
                question,
                answer,
                answered: true,
                scope: 'project',
                evidence: [
                  { relPath: 'client.ts', fromLine: 4, toLine: 4 },
                  { relPath: 'client.ts', fromLine: 7, toLine: 7 },
                ],
              },
            ],
          };
        if (r.role === AuthorRole.Critic) return { supported: true, reason: 'Виден вызов save.' };
      },
    );
    const { graph, doc } = await run();
    const requests = calls.filter((r) => r.role === AuthorRole.Resolver);
    expect(requests).toHaveLength(1);
    expect(requests[0].user).toContain('store.save(rows)');
    expect(requests[0].user).not.toMatch(/unrelated-start|other-caller-body|not-shown-between/);
    const entry = graph.documentation.find((d) => d.description.startsWith('Загружает строки.'))!;
    expect(entry.questions).toEqual([]);
    expect(entry.answers?.[0].sources).toEqual([graph.nodes.find((n) => n.name === 'persist')!.id]);
    expect(doc.pages['lib.ts'].nodes[0].description).toContain(answer);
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
      { ...files, 'service.ts': 'export class Service { start(){ server.listen(80); } }' },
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

  it('показывает неоднозначные маршруты и противоречие методов отдельно от вызовов', async () => {
    const { run, calls } = fixture({
      'client.ts': "export function send(){ axios.post('/jobs'); axios.post('/list'); }",
      'first.ts': "app.post('/jobs', start);",
      'second.ts': "server.post('/jobs', run);",
      'other.ts': "app.get('/list', list);",
    });
    const { doc } = await run({}, { mode: 'fast' });
    const request = calls.find(
      (c) => c.role === AuthorRole.Engineer && c.label?.includes(' / send / '),
    )!;
    expect(request.user).toContain('Гипотеза http [ambiguous, confidence=0]');
    expect(request.user).toMatch(/Возможный адресат — .*first\.ts/);
    expect(request.user).toMatch(/Возможный адресат — .*second\.ts/);
    expect(request.user).toContain('Гипотеза http [unresolved, confidence=0]');
    expect(request.user).toMatch(/против .*other\.ts:1 .*app\.get/);
    expect(doc.pages['client.ts'].nodes[0].dependencies).toEqual([]);
  });

  it('показывает побочный эффект и подписку как гипотезу даже при положительном вердикте', async () => {
    const { run, calls } = fixture(
      {
        'notify.ts': "export function notify(){ bus.emit('work'); }",
        'subscribe.ts': "export function subscribe(){ bus.subscribe('work', append); }",
      },
      (r) => {
        if (r.role === AuthorRole.Critic)
          return { assessment: 'supported', reason: 'Совпадают шина и имя события.' };
        if (r.role !== AuthorRole.Engineer || !r.label?.includes(' / notify / ')) return;
        const id = r.user.match(/subscribe \[([a-f0-9]+)\]/)?.[1];
        return {
          significance: 'standalone',
          description: 'Публикует событие work.',
          scenario: { text: 'Гарантирует вызов append.', nodeIds: [id] },
          questions: [],
        };
      },
    );
    const { graph, doc } = await run({}, { mode: 'fast' });
    const request = calls.find(
      (c) => c.role === AuthorRole.Engineer && c.label?.includes(' / notify / '),
    )!;
    expect(request.user).toContain('Гипотеза event [supported, confidence=');
    expect(request.user).toContain("bus.subscribe('work', append)");
    expect(request.user).not.toContain('Потребитель (calls)');
    expect(graph.hypotheses).toMatchObject([{ type: 'event', status: 'supported' }]);
    expect(doc.pages['notify.ts'].nodes[0].description).toBe('Публикует событие work.');
    expect(doc.pages['notify.ts'].nodes[0].dependents).toEqual([]);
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
    const engineer = calls.find(
      (c) => c.role === AuthorRole.Engineer && c.label?.includes(' / call / '),
    )!;
    expect(engineer.user).toContain('Гипотеза http [insufficient_evidence, confidence=');
    expect(engineer.user).toContain('http.handler');
    expect(engineer.user).toContain('Проверка адреса');
    expect(engineer.user).not.toContain("app.get('/a'");
    expect(engineer.user).not.toContain('Зависимость (calls)');
    expect(reviews).toHaveLength(2);
    expect(
      JSON.stringify(ports.output.trace.find((t) => t.phase === '09-node-verification')),
    ).toContain('refuted');
  });
});
