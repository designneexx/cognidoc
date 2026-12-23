import type { DeepNodeItem, DeepNodePlan, NodeGraph } from '@cognidoc/contracts';
import { deepLinks, sourceNodes } from '@cognidoc/contracts/deep-node';

/** Две независимые очереди нужны и при цикле, когда вызвавший узел
 * одновременно входит в подграф зависимостей. У центра всегда одна копия. */
export function buildDeepNodePlan(graph: NodeGraph, nodeId: string, version: string): DeepNodePlan {
  const nodes = sourceNodes(graph);
  if (!nodes.has(nodeId)) throw new Error('Выберите локальное объявление из текущего графа.');
  const links = deepLinks(graph, nodes);
  const forward = new Map<string, string[]>(),
    backward = new Map<string, string[]>();
  const connect = (adj: Map<string, string[]>, from: string, to: string) => {
    const list = adj.get(from) ?? [];
    list.push(to);
    adj.set(from, list);
  };
  for (const link of links) {
    connect(forward, link.from, link.to);
    connect(backward, link.to, link.from);
  }
  const docs = new Map(graph.documentation.map((d) => [d.id, d.description]));
  function item(id: string, role: DeepNodeItem['role'], depth: number): DeepNodeItem {
    const { name, owner, kind, relPath, fromLine, toLine, codeLines } = nodes.get(id)!;
    return {
      id,
      name: owner ? owner + '.' + name : name,
      kind,
      relPath,
      fromLine,
      toLine,
      codeLines,
      role,
      depth,
      description: docs.get(id),
    };
  }
  const seen = new Set([nodeId]);
  const result: DeepNodeItem[] = [];
  function visit(adj: Map<string, string[]>, consumers: boolean) {
    const queue = [{ id: nodeId, depth: 0 }];
    const visited = new Set([nodeId]);
    for (let i = 0; i < queue.length; i++) {
      const current = queue[i]!;
      for (const id of adj.get(current.id) ?? []) {
        if (visited.has(id)) continue;
        visited.add(id);
        const depth = current.depth + 1;
        queue.push({ id, depth });
        if (seen.has(id)) continue;
        seen.add(id);
        result.push(item(id, consumers ? 'consumer' : depth === 1 ? 'direct' : 'indirect', depth));
      }
    }
  }
  visit(forward, false);
  visit(backward, true);
  const limitations = [
    'Связи взяты из опубликованного графа. Динамические или неразрешённые обращения могут отсутствовать.',
  ];
  if (
    graph.explicit.some((e) => seen.has(e.from) && e.kind !== 'contains' && e.status !== 'resolved')
  )
    limitations.push('У части узлов есть внешние или неоднозначные ссылки.');
  return {
    root: item(nodeId, 'root', 0),
    nodes: result,
    // Номера строк будут получены заново из выбранных исходников.
    links: links
      .filter((e) => seen.has(e.from) && seen.has(e.to))
      .map(({ from, to, kind }) => ({ from, to, kind })),
    version,
    limitations,
  };
}
