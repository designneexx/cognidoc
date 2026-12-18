import type { AtomicNode, ExplicitRelation, NodeGraph, NodeHypothesis } from '@cognidoc/contracts';
import { FileStore } from '../being/fileStore';
import { createFingerprint } from '../io/snapshots';
import type { SourceExcerpt } from '../orchestration/inquiry';
import type { RunContext } from '../orchestration/run/context';

export type Neighbour = { node: AtomicNode; relation: string };
export type Context = {
  byId: Map<string, AtomicNode>;
  byName: Map<string, AtomicNode[]>;
  neighbours: Map<string, Neighbour[]>;
  unresolved: Map<string, string[]>;
  snippets: Map<string, string>;
  containers: Set<string>;
  hypotheses: NodeHypothesis[];
};

export function indexGraph(graph: NodeGraph, snippets: Map<string, string>): Context {
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const byName = new Map<string, AtomicNode[]>();
  const neighbours = new Map<string, Neighbour[]>();
  const unresolved = new Map<string, string[]>();
  const containers = new Set<string>();
  for (const node of graph.nodes) {
    if (node.parentId) containers.add(node.parentId);
    for (const term of new Set([node.name, node.relPath, node.id])) {
      if (!byName.has(term)) byName.set(term, []);
      byName.get(term)!.push(node);
    }
  }
  function link(id: string, relation: string, other: string) {
    const node = byId.get(other);
    if (!node || other === id) return;
    if (!neighbours.has(id)) neighbours.set(id, []);
    neighbours.get(id)!.push({ node, relation });
  }
  function connect(edge: ExplicitRelation | NodeHypothesis) {
    const implicit = 'type' in edge;
    if (!implicit && edge.kind === 'contains') return;
    const label = implicit ? 'гипотеза ' + edge.type + ' ' + edge.detail : edge.kind;
    if (edge.to && (implicit || edge.status === 'resolved')) {
      link(edge.from, '→ ' + label, edge.to);
      link(edge.to, '← ' + label, edge.from);
    } else {
      if (!unresolved.has(edge.from)) unresolved.set(edge.from, []);
      unresolved
        .get(edge.from)!
        .push([edge.status, label, implicit ? '' : edge.reference].join(' '));
      for (const candidate of edge.candidates ?? [])
        link(edge.from, 'кандидат ' + label, candidate);
    }
  }
  graph.explicit.forEach(connect);
  graph.hypotheses.forEach(connect);
  return {
    byId,
    byName,
    neighbours,
    unresolved,
    snippets,
    containers,
    hypotheses: graph.hypotheses,
  };
}

export function address(node: AtomicNode): string {
  return [node.projectId, node.relPath, node.owner, node.name, '(' + node.kind + ')', node.id]
    .filter(Boolean)
    .join(' / ');
}

/** Ключ авторского кэша включает полный хеш даже для показанного фрагмента. */
export function fingerprint(run: RunContext, nodes: AtomicNode[]): string {
  return createFingerprint(
    {
      config: run.generation.configFingerprint,
      mode: run.config.mode,
      nodes: nodes.map((n) => [n.id, n.hash, n.incomplete]),
    },
    run.generation.rulesVersion,
  ).inputHash;
}

export function excerpt(
  node: AtomicNode,
  ctx: Context,
  chars: number,
): SourceExcerpt & { id: string } {
  const content = ctx.snippets.get(node.id) ?? '';
  const visible = content.slice(0, chars);
  return {
    relPath: node.relPath,
    fromLine: node.fromLine,
    toLine: Math.min(node.toLine, node.fromLine + visible.split('\n').length - 1),
    text:
      FileStore.withLineNumbers(visible, node.fromLine) +
      (visible.length < content.length ? '\n[… фрагмент …]' : ''),
    why: address(node),
    id: node.id,
  };
}

export function promptFor(
  run: RunContext,
  node: AtomicNode,
  ctx: Context,
): {
  address: string;
  source: string;
  context: string[];
  limitations: string[];
  fingerprint: string;
  sources: string[];
  limited: boolean;
} {
  const context: string[] = [];
  const inputs = [node];
  const sources = new Set([node.id]);
  const seen = new Set<string>();
  for (const { node: other, relation } of ctx.neighbours.get(node.id) ?? []) {
    // Файл-контейнер сообщает о факте экспорта. Содержимое несвязанных узлов не входит в ключ.
    if (seen.has(other.id + relation)) continue;
    seen.add(other.id + relation);
    context.push([relation, address(other), other.declaration.slice(0, 240)].join(' '));
    sources.add(other.id);
    if (other.kind !== 'файл') inputs.push(other);
    if (context.length >= 12) break;
  }
  context.push(...(ctx.unresolved.get(node.id) ?? []).slice(0, 8));
  const raw = ctx.snippets.get(node.id) ?? '';
  const limit = Math.max(
    1,
    run.config.mode === 'fast' ? Math.min(3000, run.config.chunkChars) : run.config.maxFileChars,
  );
  const limitations: string[] = [];
  if (run.config.nodeOptions?.documentAll)
    limitations.push(
      'Запрошено описание каждой сущности. Дай содержательное описание и для малых деталей.',
    );
  if (node.incomplete) limitations.push('Структурный разбор неполон. Опирайся на видимый текст.');
  if (raw.length > limit) limitations.push('Показаны только начало и конец узла.');
  const split = Math.floor(limit / 2);
  const source =
    raw.length <= limit ? raw : raw.slice(0, split) + '\n[…]\n' + raw.slice(split - limit);
  return {
    address: address(node),
    source,
    context,
    limitations,
    fingerprint: fingerprint(run, inputs),
    sources: [...sources],
    limited: raw.length > limit,
  };
}
