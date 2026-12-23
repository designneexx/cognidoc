import type { DeepNodePlan } from './deep-node.js';
import type { AtomicNode, NodeGraph } from './node-graph.js';

type Link = DeepNodePlan['links'][number];
export type DeepLink = Link & { line?: number };
type Edges = Pick<NodeGraph, 'nodes' | 'explicit' | 'hypotheses' | 'projectId'>;

export function sourceNodes(graph: Edges): Map<string, AtomicNode> {
  const nodes = new Map<string, AtomicNode>();
  const duplicate = new Set<string>();
  for (const n of graph.nodes) {
    if (
      n.external ||
      n.projectId !== graph.projectId ||
      n.role === 'excluded' ||
      ['файл', 'file'].includes(n.kind)
    )
      continue;
    if (nodes.has(n.id)) duplicate.add(n.id);
    nodes.set(n.id, n);
  }
  for (const id of duplicate) nodes.delete(id);
  return nodes;
}

/** Ссылка на тип поля принадлежит и содержащей его декларации.
 * Например, TreeFacts.bindings: Binding[] связывает TreeFacts с Binding.
 * Само по себе соседство в файле или классе зависимостью не является. */
export function deepLinks(
  graph: Edges,
  nodes: Map<string, AtomicNode> = sourceNodes(graph),
): DeepLink[] {
  const links = new Map<string, DeepLink>();
  const add = (from: string, to: string, kind: string, line?: number) => {
    if (from === to || !nodes.has(from) || !nodes.has(to)) return;
    const key = from + '\0' + to;
    const found = links.get(key);
    if (!found || (found.kind !== 'calls' && kind === 'calls'))
      links.set(key, { from, to, kind, line });
  };
  for (const e of graph.explicit) {
    if (e.status !== 'resolved' || !e.to || e.kind === 'contains') continue;
    add(e.from, e.to, e.kind, e.line);
    const field = nodes.get(e.from);
    if (
      e.kind === 'uses' &&
      field?.parentId &&
      ['свойство', 'поле', 'property', 'field'].includes(field.kind)
    ) {
      const owner = nodes.get(field.parentId);
      if (
        owner &&
        ['тип', 'интерфейс', 'структура', 'запись', 'класс', 'type', 'interface', 'class'].includes(
          owner.kind,
        )
      )
        add(owner.id, e.to, 'field', e.line);
    }
  }
  for (const h of graph.hypotheses)
    if (h.to && (h.verdict?.status ?? h.status) === 'supported')
      add(h.from, h.to, 'hypothesis:' + h.type);
  return [...links.values()];
}
