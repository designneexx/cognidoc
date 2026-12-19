import { readFileSync } from 'node:fs';
import type { ExplicitRelation, NodeGraph } from '@cognidoc/contracts';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../config';
import { createInMemoryOutputSink } from '../system/io/fsOutputSink';
import { createInMemoryStorage } from '../system/io/fsStorage';
import { indexGraph } from '../system/nodeGraph/context';
import { projectPages } from '../system/nodeGraph/projection';
import { buildNodeStructure } from '../system/nodeGraph/structure';
import { usageContext } from '../system/nodeGraph/usage';
import { openRun } from '../system/orchestration/run/context';
import { mapStructure } from '../system/orchestration/run/structure';
import { makeProject } from './fixture';

async function examine(files: Record<string, string>) {
  const { rootDir, cleanup } = makeProject(files);
  try {
    const run = await openRun(rootDir, loadConfig({ nodeGraph: true, dryRun: true }), {
      storage: createInMemoryStorage(),
      output: createInMemoryOutputSink(),
    });
    const original = await mapStructure(run);
    const { nodes, explicit, snippets, usageLines, forwards } = buildNodeStructure(
      run,
      original,
      'app',
    );
    const graph: NodeGraph = {
      projectId: 'app',
      version: 1,
      nodes,
      explicit,
      limitations: [],
      hypotheses: [],
      documentation: nodes
        .filter((n) => n.kind !== 'файл')
        .map((n) => ({
          id: n.id,
          description: n.name,
          source: 'model',
          significance: 'standalone',
          sources: [n.id],
          questions: [],
        })),
    };
    const ctx = indexGraph(graph, snippets, usageLines);
    ctx.forwards = forwards;
    function find(caller: string, reference: string, kind: ExplicitRelation['kind'] = 'calls') {
      const edge = explicit.find(
        (e) =>
          e.reference === reference && e.kind === kind && ctx.byId.get(e.from)?.name === caller,
      );
      if (!edge) throw new Error('Нет связи ' + caller + ' → ' + reference);
      const source = ctx.byId.get(edge.from)!;
      return {
        edge,
        forwarded: forwards.get(edge)?.map((e) => e.reference) ?? [],
        quotes: usageContext(edge, source, ctx),
        target: edge.to && ctx.byId.get(edge.to)?.name,
      };
    }
    return { graph, ctx, original, find };
  } finally {
    cleanup();
  }
}

describe('строки использования результата в узловой генерации', () => {
  it('на реальном categories.ts показывает построение Map и передачу его в describeCategory, включая опубликованные usages', async () => {
    const code = readFileSync(new URL('../system/emit/categories.ts', import.meta.url), 'utf8');
    const { graph, ctx, original, find } = await examine({ 'categories.ts': code });
    const { quotes, target, forwarded } = find('buildCategories', 'synthesisByName');
    expect(target).toBe('synthesisByName');
    expect(forwarded).toEqual(['describeCategory']);
    expect(quotes.map((q) => q.text)).toEqual([
      'const synthesis = synthesisByName(input);',
      'describeCategory(capability, { ...input, nodes }, synthesis),',
    ]);
    for (const q of quotes) expect(code.split('\n')[q.line - 1].trim()).toBe(q.text);
    expect(find('buildCategories', 'describeCategory').edge.line).toBe(quotes[1].line);
    expect(find('synthesisByName', 'CategoryInput', 'uses').target).toBe('CategoryInput');

    const { representations } = projectPages(graph, ctx, original);
    const entries = [...representations.values()].flatMap((r) => r.nodes ?? []);
    const usages = quotes.map((q) => ({ ...q, relPath: 'categories.ts' }));
    const source = entries.find((n) => n.name === 'synthesisByName')!;
    const caller = entries.find((n) => n.name === 'buildCategories')!;
    expect(source.dependents.find((r) => r.name === 'buildCategories')?.usages).toEqual(usages);
    expect(caller.dependencies.find((r) => r.name === 'synthesisByName')?.usages).toEqual(usages);
  });

  it('разрешает TS-типы и вызовы с алиасами. Отделяет аргумент от результата внешнего вызова', async () => {
    const { find } = await examine({
      'types.ts':
        'export type Payload = { amount: number };\nexport function load(){return { amount: 42 }}',
      'app.ts': [
        "import { type Payload as Row, load as get } from './types';",
        'function receive(rows: Array<Row>) { return rows.length; }',
        'function handle() {',
        '  const count = receive(',
        '    get()',
        '  );',
        '  return count;',
        '}',
        'function read() { return get(); }',
      ].join('\r\n'),
    });
    expect(find('receive', 'Row', 'uses').target).toBe('Payload');
    expect(find('handle', 'get').target).toBe('load');
    expect(find('handle', 'get').forwarded).toEqual(['receive']);
    expect(find('handle', 'get').quotes).toEqual([
      { line: 5, text: 'get()' },
      { line: 4, text: 'const count = receive(' },
    ]);
    expect(find('handle', 'receive').quotes).toEqual([
      { line: 4, text: 'const count = receive(' },
      { line: 7, text: 'return count;' },
    ]);
    expect(find('read', 'get').quotes).toEqual([
      { line: 9, text: 'function read() { return get(); }' },
    ]);
  });

  it('связывает передачу результата по синтаксису, игнорирует вызов на той же строке и отсеивает дубли проекции', async () => {
    const { find, graph, ctx, original } = await examine({
      'example.ts': [
        'function create(){return 1}',
        'function store(v: number){}',
        'function ignored(){}',
        'function run() {',
        '  let next;',
        '  ignored(); next = create();',
        '  store(',
        '    next,',
        '  );',
        '  next = 0;',
        '  ignored(); ignored();',
        '  use(next);',
        '}',
      ].join('\n'),
    });
    const created = find('run', 'create');
    expect(created.forwarded).toEqual(['store']);
    expect(created.quotes.map((q) => q.line)).toEqual([6, 7, 8]);
    const { representations } = projectPages(graph, ctx, original);
    const entries = [...representations.values()].flatMap((r) => r.nodes ?? []);
    const ignored = entries.find((n) => n.name === 'ignored')!;
    expect(ignored.dependents).toHaveLength(1);
    expect(ignored.dependents[0].usages.map((q) => q.line)).toEqual([6, 11]);
  });

  it('сохраняет связь через локальный псевдоним без подмены значением из for-of', async () => {
    const { find } = await examine({
      'job.ts': [
        'function make() { return 1; }',
        'function send(v: number){}',
        'function ignore(v: number){}',
        'function run(items: number[]) {',
        '  let value = make();',
        '  for (const value of items) ignore(value);',
        '  const result = value;',
        '  value = 0;',
        '  send(result);',
        '}',
      ].join('\n'),
    });
    const usage = find('run', 'make');
    expect(usage.quotes.map((q) => q.line)).toEqual([5, 7, 9]);
    expect(usage.forwarded).toEqual(['send']);
  });

  it('не принимает тёзок, затенённые аргументы, строковые литералы и новое значение за результат', async () => {
    const { find } = await examine({
      'job.js': [
        'function make() { return 1; }',
        'function run(items) {',
        '  let value = make();',
        '  // value.toString()',
        '  audit("value");',
        '  items.forEach(value => consume(value));',
        '  { const value = 0; consume(value); }',
        '  inspect(items.value);',
        '  consume(value);',
        '  value = 12;',
        '  return value;',
        '}',
      ].join('\n'),
    });
    expect(find('run', 'make').quotes).toEqual([
      { line: 3, text: 'let value = make();' },
      { line: 9, text: 'consume(value);' },
    ]);
  });

  it('в Python находит чтение переменной и останавливается при повторной записи', async () => {
    const { find } = await examine({
      'task.py': [
        'def collect():',
        '    return {"id": 5}',
        'def save():',
        '    row = collect()',
        '    persist(row["id"])',
        '    row = None',
        '    return row',
      ].join('\n'),
    });
    expect(find('save', 'collect').quotes).toEqual([
      { line: 4, text: 'row = collect()' },
      { line: 5, text: 'persist(row["id"])' },
    ]);
  });

  it('ограничивает число и размер цитат и сохраняет обращение в конце длинной строки', async () => {
    const { find } = await examine({
      'client.ts': [
        'const LIMIT = 3;',
        'function collect(){return []}',
        'async function consume(){',
        '  const max = LIMIT;',
        '  const rows = await collect();',
        ...Array.from({ length: 140 }, (_, i) => '  skip(' + i + ');'),
        ...Array.from({ length: 20 }, (_, i) => '  persist(rows, ' + i + ');'),
        '  return max;',
        '}',
        'function more(){' + ' '.repeat(900) + 'collect();}',
      ].join('\n'),
    });
    const { quotes } = find('consume', 'collect');
    expect(quotes).toHaveLength(4);
    expect(quotes[1].text).toBe('persist(rows, 0);');
    expect(find('consume', 'LIMIT', 'uses').quotes.map((q) => q.text)).toEqual([
      'const max = LIMIT;',
      'return max;',
    ]);
    const text = find('more', 'collect').quotes[0].text;
    expect(text.length).toBeLessThanOrEqual(260);
    expect(text).toContain('collect();');
  });
});
