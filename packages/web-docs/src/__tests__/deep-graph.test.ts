import type { DeepNodeItem } from '@cognidoc/contracts';
import { describe, expect, it } from 'vitest';
import { deepGraphLayout } from '../components/deepGraphLayout';

function item(id: string, role: DeepNodeItem['role'], depth: number, lines = 1): DeepNodeItem {
  return {
    id,
    role,
    depth,
    name: 'run',
    kind: 'метод',
    relPath: id + '.ts',
    fromLine: 1,
    toLine: lines,
    codeLines: lines,
  };
}
const root = item('center', 'root', 0);
const direct = item('dependency', 'direct', 1, 25);
const consumer = item('consumer', 'consumer', 1, 100);
const caller = item('caller', 'consumer', 2);
const indirect = item('inner', 'indirect', 2);
const link = (from: DeepNodeItem, to: DeepNodeItem) => ({
  from: from.id,
  to: to.id,
  kind: 'calls',
});

describe('3D-граф глубокого разбора', () => {
  it('сохраняет центр, разные формы зависимостей, смежных вызовов и цепочку потребителей', () => {
    const outer = item('outer', 'consumer', 3);
    const related = item('related', 'context', 2);
    const nodes = [indirect, caller, direct, consumer, outer, related];
    const links = [
      link(root, direct),
      link(direct, indirect),
      link(caller, consumer),
      link(consumer, root),
      link(outer, caller),
      link(consumer, related),
    ];
    const plan = { root, nodes, links };
    const { nodes: placed, links: arrows } = deepGraphLayout(plan);
    expect(placed[0]).toMatchObject({
      item: root,
      position: [0, 0, 0],
      color: '#e34b4b',
      lines: 27,
      ownLines: 1,
    });
    expect(placed.map((n) => n.shape)).toEqual([
      'sphere',
      'sphere',
      'cube',
      'cylinder',
      'cylinder',
      'cube',
      'cube',
    ]);
    expect(placed[1]?.item).toBe(direct);
    expect(placed[1]?.lines).toBe(26);
    expect(placed[2]?.color).toBe('#579fff');
    expect(placed[2]?.lines).toBeUndefined();
    const changed = deepGraphLayout({
      ...plan,
      nodes: nodes.map((n) => (n === consumer ? { ...n, codeLines: 50000 } : n)),
    });
    expect(changed.nodes.map((n) => [n.lines, n.size, n.color])).toEqual(
      placed.map((n) => [n.lines, n.size, n.color]),
    );
    expect(arrows.map((l) => link(l.source.item, l.target.item))).toEqual(links);
    expect(plan.nodes).toEqual([indirect, caller, direct, consumer, outer, related]);
  });
  it('общая функция в двух ветвях входит в объём центра один раз, и цвет соответствует сумме', () => {
    const source = item('sourceCode', 'root', 0, 3);
    const other = item('otherFunc', 'direct', 1, 1);
    const child = item('childFunction', 'direct', 1, 2);
    const deep = item('deepFunc', 'indirect', 2, 2);
    const { nodes } = deepGraphLayout({
      root: source,
      nodes: [other, child, deep, consumer],
      links: [
        link(source, other),
        link(source, child),
        link(child, other),
        link(child, deep),
        link(consumer, source),
      ],
    });
    const [center, helper, branch, , leaf] = nodes;
    expect(nodes.map((n) => n.lines)).toEqual([8, 1, 5, undefined, 2]);
    expect(center?.color).toBe('#e34b4b');
    expect(leaf?.color).toBe('#e4cf46');
    expect(leaf!.size).toBeGreaterThan(helper!.size);
    expect(branch!.size).toBeGreaterThan(leaf!.size);
    expect(center!.size).toBeGreaterThan(branch!.size);
  });
  it('повторно размещает сотни узлов без потерь и без изменения исходных рёбер', () => {
    const nodes = Array.from({ length: 500 }, (_, i) => item('node-' + i, 'indirect', 2 + i));
    const plan = { root, nodes, links: nodes.map((n) => link(direct, n)).concat(link(root, root)) };
    const layout = deepGraphLayout(plan);
    expect(layout.links).toEqual([]);
    expect(layout.nodes).toHaveLength(501);
    expect(new Set(layout.nodes.map((n) => n.position.join(','))).size).toBe(501);
    expect(deepGraphLayout(plan)).toEqual(layout);
    expect(
      layout.nodes.every(({ position: [x, y], size }) => Math.hypot(x, y) + size < layout.radius),
    ).toBe(true);
  });
});
