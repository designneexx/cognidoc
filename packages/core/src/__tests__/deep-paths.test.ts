import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AtomicNode, DeepNodeItem, DeepNodePlan, ExplicitRelation } from '@cognidoc/contracts';
import type { DeepLink } from '@cognidoc/contracts/deep-node';
import { describe, it, expect } from 'vitest';
import { buildDependencyGraph } from '../system/graph/importGraph';
import { deepPaths } from '../system/nodeGraph/deepPaths';
import { buildDeepNodePlan } from '../system/nodeGraph/deepPlan';
import { deepSources, selectDeepNodes } from '../system/nodeGraph/deepSources';
import { buildNodeStructure, createNodeSyntaxIndex } from '../system/nodeGraph/structure';
import { readSelection } from '../system/orchestration/selected';
import { makeProject } from './fixture';

function atom(id: string): AtomicNode {
  return {
    id,
    name: id,
    kind: 'функция',
    declaration: 'function ' + id,
    projectId: 'shop',
    fromLine: 1,
    toLine: 30,
    relPath: id + '.ts',
    hash: id,
    incomplete: false,
  };
}
const call = (from: string, to: string, line?: number): DeepLink => ({
  from,
  to,
  line,
  kind: 'calls',
});
function fixture(
  links: DeepLink[],
  excluded: string[] = [],
  extra: string[] = [],
  tests: string[] = [],
  explicit: ExplicitRelation[] = [],
) {
  const ids = [...new Set(['root', ...links.flatMap((l) => [l.from, l.to])])];
  const nodes = ids.map((id) => ({ ...atom(id), test: tests.includes(id) }));
  const item = (id: string): DeepNodeItem => ({
    ...atom(id),
    role: id === 'root' ? 'root' : extra.includes(id) ? 'context' : 'direct',
    depth: id === 'root' ? 0 : 1,
  });
  const plan: DeepNodePlan = {
    root: item('root'),
    nodes: ids.slice(1).map(item),
    links,
    version: 'v1',
    limitations: [],
  };
  return deepPaths({
    plan,
    nodes: nodes.filter((n) => !excluded.includes(n.id)),
    links: links.filter((l) => !excluded.includes(l.from) && !excluded.includes(l.to)),
    explicit,
    changed: [],
  });
}

describe('системные пути выбранного узла', () => {
  it('различает две независимые ветви потребителей и привязывает каждую строку к вызывающему коду', () => {
    const result = fixture(
      [
        call('A', 'root', 4),
        call('B', 'root', 6),
        call('C', 'A', 9),
        call('D', 'C', 11),
        call('E', 'B', 3),
        call('F', 'E', 10),
        call('G', 'E', 19),
        call('H', 'F', 13),
      ],
      [],
      [],
      ['H'],
    );
    const paths = result.consumers;
    expect(paths[0]?.ids).toEqual(['D', 'C', 'A', 'root']);
    expect(paths[0]?.text).toContain('D → C → A → root');
    expect(paths[0]?.text).toContain('(D, D.ts:11)');
    expect(paths[0]?.text).toContain('(C, C.ts:9)');
    expect(paths[0]?.text).toContain('(A, A.ts:4)');
    expect(paths[0]?.verified).toBe(true);
    expect(paths[1]?.ids).toEqual(['F', 'E', 'B', 'root']);
    expect(paths.find((p) => p.ids[0] === 'H')?.text).toContain('Тестовая цепочка');
    expect(paths.some((p) => p.ids.includes('A') && p.ids.includes('B'))).toBe(false);
    expect(paths.some((p) => p.ids[0] === 'B' && p.ids.length === 2)).toBe(true);
  });
  it('показывает известный путь до границы снимка, отличает ссылки от вызовов и исключает дубли в цикле', () => {
    const paths = fixture([
      call('root', 'a', 3),
      call('root', 'a', 4),
      call('a', 'b', 10),
      call('b', 'a', 7),
      call('b', 'c'),
      call('c', 'd', 8),
      { from: 'b', to: 'type', line: 8, kind: 'uses' },
    ]);
    const tail = paths.dependencies.find((p) => p.ids.at(-1) === 'd')!;
    expect(tail.verified).toBe(false);
    expect(tail.text).toContain('по снимку');
    expect(paths.dependencies.find((p) => p.ids.at(-1) === 'b')?.verified).toBe(true);
    expect(paths.dependencies.find((p) => p.ids.at(-1) === 'type')?.text).toContain(
      'ссылка (b, b.ts:8)',
    );
    expect(paths.dependencies.filter((p) => p.ids.at(-1) === 'a')).toHaveLength(1);
    for (const p of paths.dependencies) expect(new Set(p.ids).size).toBe(p.ids.length);
    expect(paths.boundaries.join(' ')).toContain('(c, c.ts:1)');
  });
  it('при исключении посредника обе стороны остаются раздельными, смежный вызов потребителя не становится звеном', () => {
    const paths = fixture(
      [
        call('root', 'a', 4),
        call('a', 'off', 5),
        call('off', 'b', 6),
        call('b', 'tail', 11),
        call('consumer', 'root', 2),
        call('consumer', 'context', 3),
        call('context', 'consumer', 4),
      ],
      ['off'],
      ['context'],
    );
    expect(paths.dependencies.map((p) => p.ids)).toEqual([['root', 'a']]);
    expect(paths.consumers.map((p) => p.ids)).toEqual([['consumer', 'root']]);
    expect(paths.boundaries.join(' ')).toContain('исключённый узел');
    expect(paths.boundaries.join(' ')).not.toContain('context');
    expect(paths.coverage.join(' ')).toContain('смежных вызовов — 1');
  });
  it('сохраняет оба пути от общего потребителя, не повторяет прохождение цикла', () => {
    const { consumers } = fixture([
      call('a', 'root', 4),
      call('b', 'root', 6),
      call('c', 'a', 9),
      call('c', 'b', 12),
      call('root', 'c', 5),
    ]);
    expect(consumers.map((p) => p.ids)).toContainEqual(['c', 'a', 'root']);
    expect(consumers.map((p) => p.ids)).toContainEqual(['c', 'b', 'root']);
    expect(consumers.every((p) => p.ids.length <= 3)).toBe(true);
  });
  it('на длинных ромбах ограничивает число примеров, сохраняя конечный путь и прямые контакты', () => {
    const links = [call('root', 'a0', 1), call('root', 'b0', 2)];
    for (let i = 0; i < 60; i++)
      for (const from of ['a', 'b'])
        for (const to of ['a', 'b']) links.push(call(from + i, to + (i + 1), 5));
    const { dependencies, coverage } = fixture(links);
    expect(dependencies.some((p) => p.ids.length === 62)).toBe(true);
    expect(dependencies.filter((p) => p.ids.length === 2)).toHaveLength(2);
    expect(dependencies.length).toBeLessThan(links.length);
    expect(coverage.join(' ')).toContain('примеры цепочек');
  });
  it('обозначает динамический вызов и внешнюю границу, не строит непрочитанных переходов', () => {
    const paths = fixture(
      [call('root', 'caller', 7)],
      [],
      [],
      [],
      [
        {
          from: 'root',
          kind: 'calls',
          line: 8,
          status: 'unresolved',
          reference: 'ctx.provider.complete',
        },
        { from: 'caller', kind: 'calls', line: 2, status: 'external', reference: 'fetch' },
      ],
    );
    expect(paths.boundaries.join(' ')).toContain('ctx.provider.complete');
    expect(paths.boundaries.join(' ')).toContain('Внешний вызов');
    expect(paths.dependencies[0]?.text).toContain('fetch');
    expect(paths.dependencies).toHaveLength(1);
  });
  it('сверяет изменившиеся строки, число файлов и не переносит старый вызов в доказательства', async () => {
    const { rootDir, cleanup } = makeProject({
      'app.ts':
        "import { helper } from './helper';\nexport function root() { return helper(); }\nexport function run() {return root();}\n",
      'helper.ts': 'export function helper() {return 3;}',
    });
    try {
      const options = { rootDir, paths: ['app.ts', 'helper.ts'] };
      const { being, store, identity } = await readSelection(options);
      const syntax = createNodeSyntaxIndex();
      const { nodes, explicit } = buildNodeStructure(
        { being, store, syntax },
        buildDependencyGraph(being, store, syntax),
        'shop',
      );
      const graph = {
        nodes,
        projectId: 'shop',
        explicit,
        version: 1 as const,
        hypotheses: [],
        documentation: [],
        limitations: [],
      };
      const plan = buildDeepNodePlan(graph, nodes.find((n) => n.name === 'root')!.id, 'v1');
      const selection = selectDeepNodes(
        graph,
        plan,
        plan.nodes.map((n) => n.id),
      );
      writeFileSync(
        join(rootDir, 'app.ts'),
        "import { helper } from './helper';\n\nexport function root() { return 2; }\nexport function run() {\n  return root();\n}\n",
      );
      const { paths } = await deepSources(
        await readSelection(options),
        selection,
        plan,
        new AbortController().signal,
        identity.fingerprints,
      );
      expect(paths.dependencies[0]?.verified).toBe(false);
      expect(paths.consumers[0]?.verified).toBe(true);
      expect(paths.consumers[0]?.text).toContain('(run, app.ts:5)');
      expect(paths.coverage.join(' ')).toContain(
        'Файлов без совпадения с отпечатком публикации — 1 (app.ts)',
      );
      expect(paths.coverage.join(' ')).toContain('только по снимку — 1');
    } finally {
      cleanup();
    }
  });
});
