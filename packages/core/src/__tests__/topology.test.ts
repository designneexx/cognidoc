import { describe, it, expect } from 'vitest';
import { computeTopology } from '../system/graph/topology';
import type { DependencyGraph } from '../types';

/**
 * Порядок понимания — чистая функция от графа, поэтому проверяется без LLM.
 * Здесь же зафиксирован главный сценарий, на котором ломалась исходная схема:
 * цикл A→B→A, для которого топологической сортировки не существует.
 */

function graphOf(edges: [string, string][]): DependencyGraph {
  const dependencies = new Map<string, Set<string>>();
  const dependents = new Map<string, Set<string>>();

  const ensure = (id: string): void => {
    if (!dependencies.has(id)) dependencies.set(id, new Set());
    if (!dependents.has(id)) dependents.set(id, new Set());
  };

  for (const [from, to] of edges) {
    ensure(from);
    ensure(to);
    dependencies.get(from)!.add(to);
    dependents.get(to)!.add(from);
  }

  return {
    edges: edges.map(([from, to]) => ({ from, to, specifier: to, status: 'resolved' as const })),
    dependencies,
    dependents,
    externals: new Map(),
    quality: new Map(),
  };
}

function layerOf(layers: { fileIds: string[] }[][], fileId: string): number {
  return layers.findIndex((layer) => layer.some((component) => component.fileIds.includes(fileId)));
}

describe('computeTopology', () => {
  it('раскладывает цепочку по слоям снизу вверх', () => {
    // main → scanner → types
    const graph = graphOf([
      ['main', 'scanner'],
      ['scanner', 'types'],
    ]);
    const topology = computeTopology(['main', 'scanner', 'types'], graph);

    expect(layerOf(topology.layers, 'types')).toBe(0);
    expect(layerOf(topology.layers, 'scanner')).toBe(1);
    expect(layerOf(topology.layers, 'main')).toBe(2);
  });

  it('сворачивает цикл A→B→A в одну компоненту', () => {
    const graph = graphOf([
      ['a', 'b'],
      ['b', 'a'],
    ]);
    const topology = computeTopology(['a', 'b'], graph);

    expect(topology.components).toHaveLength(1);
    expect(topology.components[0]!.fileIds).toEqual(['a', 'b']);
    expect(topology.components[0]!.isCycle).toBe(true);
  });

  it('сворачивает цикл длиной три и оставляет остальных вне его', () => {
    const graph = graphOf([
      ['a', 'b'],
      ['b', 'c'],
      ['c', 'a'],
      ['d', 'a'],
    ]);
    const topology = computeTopology(['a', 'b', 'c', 'd'], graph);

    const cycle = topology.components.find((component) => component.fileIds.length > 1);
    expect(cycle?.fileIds).toEqual(['a', 'b', 'c']);

    const standalone = topology.components.find((component) => component.fileIds[0] === 'd');
    expect(standalone?.isCycle).toBe(false);

    // d зависит от цикла, значит идёт слоем выше.
    expect(layerOf(topology.layers, 'd')).toBeGreaterThan(layerOf(topology.layers, 'a'));
  });

  it('не теряет ни одного файла при наличии цикла', () => {
    const graph = graphOf([
      ['a', 'b'],
      ['b', 'a'],
      ['c', 'a'],
      ['d', 'c'],
    ]);
    const topology = computeTopology(['a', 'b', 'c', 'd', 'lonely'], graph);

    const placed = topology.layers
      .flat()
      .flatMap((component) => component.fileIds)
      .sort();
    expect(placed).toEqual(['a', 'b', 'c', 'd', 'lonely']);
  });

  it('ромб: обе ветви ниже вершины, вершина выше обеих', () => {
    // top → left, top → right, left → base, right → base
    const graph = graphOf([
      ['top', 'left'],
      ['top', 'right'],
      ['left', 'base'],
      ['right', 'base'],
    ]);
    const topology = computeTopology(['top', 'left', 'right', 'base'], graph);

    expect(layerOf(topology.layers, 'base')).toBe(0);
    expect(layerOf(topology.layers, 'left')).toBe(1);
    expect(layerOf(topology.layers, 'right')).toBe(1);
    expect(layerOf(topology.layers, 'top')).toBe(2);
  });

  it('файлы без зависимостей все попадают в нулевой слой', () => {
    const topology = computeTopology(['a', 'b', 'c'], graphOf([]));
    expect(topology.layers).toHaveLength(1);
    expect(topology.layers[0]).toHaveLength(3);
  });

  it('самоимпорт помечается циклом, но слой не ломает', () => {
    const graph = graphOf([['a', 'a']]);
    const topology = computeTopology(['a'], graph);

    expect(topology.components[0]!.isCycle).toBe(true);
    expect(topology.layers).toHaveLength(1);
  });

  it('выдерживает длинную цепочку без переполнения стека', () => {
    const ids = Array.from({ length: 5000 }, (_, i) => `f${i}`);
    const edges = ids.slice(0, -1).map((id, i) => [id, ids[i + 1]!] as [string, string]);

    const topology = computeTopology(ids, graphOf(edges));

    expect(topology.components).toHaveLength(5000);
    expect(topology.layers).toHaveLength(5000);
  });
});
