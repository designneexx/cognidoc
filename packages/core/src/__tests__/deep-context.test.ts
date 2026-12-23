import { unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { NodeGraph } from '@cognidoc/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import { buildDependencyGraph } from '../system/graph/importGraph';
import { addDeepContext } from '../system/nodeGraph/deepContext';
import { buildDeepNodePlan } from '../system/nodeGraph/deepPlan';
import { buildNodeStructure, createNodeSyntaxIndex } from '../system/nodeGraph/structure';
import { readSelection } from '../system/orchestration/selected';
import { makeProject } from './fixture';

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

const code = [
  "import {run, discover as find, known, apply, ignore} from './steps';",
  'function use(value: number){return value}',
  'async function layer(){',
  "  ignore('find');",
  '  const data = find();',
  "  const result = await run({ data, contexts: known(), fn: () => ignore(), key: 'ignore' });",
  '  use(result.value);',
  '  use(result.extra);',
  '  for(const [name, role] of result.roles) { apply(name, role); }',
  '  for(const [name, role] of unrelated.roles) { ignore(name, role); }',
  '  { const result = another; ignore(result); }',
  '  ignore({result: false});',
  '}',
  'function delegate(){return use(run(find()));}',
].join('\n');
async function example(extra: Record<string, string> = {}) {
  const files = {
    'steps.ts': ['run', 'discover', 'known', 'apply', 'ignore']
      .map((n) => 'export function ' + n + '(){return 1}')
      .join('\n'),
    'caller.ts': code,
    ...extra,
  };
  const { rootDir, cleanup } = makeProject(files);
  cleanups.push(cleanup);
  const { being, store } = await readSelection({ rootDir, paths: Object.keys(files) });
  const syntax = createNodeSyntaxIndex();
  const { nodes, explicit } = buildNodeStructure(
    { being, store, syntax },
    buildDependencyGraph(being, store, syntax),
    'demo',
  );
  const graph: NodeGraph = {
    nodes,
    explicit,
    projectId: 'demo',
    version: 1,
    limitations: [],
    documentation: [],
    hypotheses: [],
  };
  const id = (name: string) => nodes.find((n) => n.name === name)!.id;
  const plan = buildDeepNodePlan(graph, id('run'), 'version');
  return { graph, plan, id, rootDir, caller: join(rootDir, 'caller.ts') };
}
describe('контекст входов и результатов глубокого разбора', () => {
  it('отбирает аргументы, поля результата и передачу из for … of, сохраняя связи по id при смещении строк', async () => {
    const { graph, plan, id, rootDir, caller } = await example();
    writeFileSync(caller, '// новая строка\n\n' + code);
    unlinkSync(join(rootDir, 'steps.ts'));
    const result = await addDeepContext(plan, graph, rootDir);
    const nearby = result.nodes.filter((n) => n.role === 'context');
    expect(nearby.map((n) => n.name).sort()).toEqual(['apply', 'discover', 'known', 'use']);
    expect(result.root.codeLines).toBe(1);
    expect(result.nodes.find((n) => n.name === 'layer')?.codeLines).toBe(9);
    expect(nearby.map((n) => n.codeLines)).toEqual([1, 1, 1, 1]);
    expect(result.links).toContainEqual({ from: id('layer'), to: id('apply'), kind: 'calls' });
    expect(result.links.filter((e) => e.to === id('use'))).toHaveLength(2);
    expect(result.links).toContainEqual({
      from: id('delegate'),
      to: id('discover'),
      kind: 'calls',
    });
    expect(result.limitations.join(' ')).toContain('Контекст');
    expect(await addDeepContext(result, graph, rootDir)).toEqual(result);
  });
  it('при замене импорта, изменении тела или недоступности вызывающего файла остаётся исходный план', async () => {
    const { graph, plan, rootDir, caller } = await example();
    writeFileSync(caller, code.replace('./steps', './other'));
    expect(await addDeepContext(plan, graph, rootDir)).toEqual(plan);
    writeFileSync(caller, code.replace('discover as find', 'ignore as find'));
    const rebound = await addDeepContext(plan, graph, rootDir);
    expect(rebound.nodes.some((n) => n.name === 'discover')).toBe(false);
    expect(rebound.nodes.some((n) => n.name === 'apply')).toBe(true);
    writeFileSync(
      caller,
      code.replace('result.value', 'result.changed').replace('use(run(find()))', 'run(0)'),
    );
    expect(await addDeepContext(plan, graph, rootDir)).toEqual(plan);
    unlinkSync(caller);
    expect(await addDeepContext(plan, graph, rootDir)).toEqual({
      ...plan,
      limitations: [...plan.limitations, expect.stringContaining('Не удалось сверить')],
    });
    await expect(addDeepContext(plan, graph, rootDir, AbortSignal.abort())).rejects.toMatchObject({
      name: 'AbortError',
    });
  });
  it('ограничивает чтение исходников без исключения потребителей из плана', async () => {
    const extra = Object.fromEntries(
      Array.from({ length: 15 }, (_, i) => [
        'z' + i + '.ts',
        "import {run,apply} from './steps';\nfunction handler(){apply(run());}",
      ]),
    );
    const { graph, plan, rootDir } = await example(extra);
    const result = await addDeepContext(plan, graph, rootDir);
    expect(result.nodes.filter((n) => n.role === 'consumer')).toHaveLength(17);
    expect(result.limitations.join(' ')).toContain('12 из 16');
    expect(
      result.links.filter((e) => e.to === result.nodes.find((n) => n.name === 'apply')?.id),
    ).toHaveLength(12);
  });
  it('не добавляет исключённые, посторонние, внешние или недоказанные цели', async () => {
    const { graph, plan, rootDir, id } = await example();
    const byName = (name: string) => graph.nodes.find((n) => n.name === name)!;
    byName('known').role = 'excluded';
    byName('apply').projectId = 'other';
    byName('discover').external = true;
    for (const e of graph.explicit) if (e.to === id('use')) e.status = 'ambiguous';
    expect(await addDeepContext(plan, graph, rootDir)).toEqual(plan);
  });
});
