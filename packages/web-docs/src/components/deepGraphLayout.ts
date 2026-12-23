import type { DeepNodeItem, DeepNodePlan } from '@cognidoc/contracts';
import { volumeColor } from './graphAppearance';
import { dependencyVolumes, ownCodeLines, volumeRatio } from './graphVolume';

export type PlacedNode = {
  item: DeepNodeItem;
  shape: 'sphere' | 'cylinder' | 'cube';
  position: [number, number, number];
  color: string;
  size: number;
  lines?: number;
  ownLines?: number;
  estimated?: boolean;
};

const shapes: Record<DeepNodeItem['role'], PlacedNode['shape']> = {
  root: 'sphere',
  direct: 'sphere',
  indirect: 'cylinder',
  context: 'cylinder',
  consumer: 'cube',
};

/** Центр остаётся на месте при выборе. Каждый ближний уровень занимает своё
 * кольцо. В плотной части графа соседние уровни заполняют его вместе. */
export function deepGraphLayout(plan: Pick<DeepNodePlan, 'root' | 'nodes' | 'links'>) {
  // Чистые потребители отмечены кубами. Они не участвуют и в нормировке,
  // иначе большой вызывающий модуль менял бы цвет центрального узла.
  const weighted = [plan.root, ...plan.nodes].filter((item) => item.role !== 'consumer');
  const inputs = new Map(
    weighted.map((item) => [
      item.id,
      {
        id: item.id,
        lines: ownCodeLines(item),
        estimated: item.codeLines === undefined,
        dependencies: new Set<string>(),
      },
    ]),
  );
  for (const { from, to, kind } of plan.links) {
    if (kind !== 'contains') inputs.get(from)?.dependencies.add(to);
  }
  const totals = dependencyVolumes(inputs.values());
  const maximum = weighted.reduce((max, item) => Math.max(max, totals.get(item.id)!.lines), 0);
  const minimumSize = plan.nodes.length <= 25 ? 10 : 8;
  function place(item: DeepNodeItem, position: PlacedNode['position']): PlacedNode {
    const shape = shapes[item.role];
    if (item.role === 'consumer')
      return { item, shape, position, color: '#579fff', size: minimumSize + 2 };
    const { lines, estimated } = totals.get(item.id)!;
    const volume = volumeRatio(lines, maximum);
    return {
      item,
      shape,
      position,
      lines,
      ownLines: inputs.get(item.id)!.lines,
      estimated,
      color: volumeColor(volume),
      size: minimumSize + volume * 7,
    };
  }
  const nodes: PlacedNode[] = [place(plan.root, [0, 0, 0])];
  const sorted = [...plan.nodes].sort(
    (a, b) => a.depth - b.depth || Number(a.role === 'consumer') - Number(b.role === 'consumer'),
  );
  let radius = 0;
  let start = 0;
  while (start < sorted.length) {
    const depth = sorted[start]!.depth;
    radius += !radius ? 90 : sorted.length > 25 ? 51 : 75;
    const capacity = Math.floor((2 * Math.PI * radius) / 48);
    let count = 1;
    while (
      count < capacity &&
      start + count < sorted.length &&
      (depth > 3 || sorted[start + count]!.depth === depth)
    )
      count++;
    for (let i = 0; i < count; i++) {
      const item = sorted[start + i]!;
      const angle = (2 * Math.PI * i) / count + Math.sin(radius / 50) * 0.32;
      nodes.push(
        place(item, [
          radius * Math.cos(angle),
          radius * Math.sin(angle),
          radius * 0.28 * Math.sin(angle * 3 + i),
        ]),
      );
    }
    start += count;
  }
  const index = new Map(nodes.map((n) => [n.item.id, n]));
  const links = plan.links.flatMap(({ from, to }) => {
    const source = index.get(from);
    const target = index.get(to);
    return source && target && source !== target ? [{ source, target }] : [];
  });
  return { nodes, links, radius: radius ? radius + 40 : 96 };
}
