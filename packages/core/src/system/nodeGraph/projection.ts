import type { AtomicNode, NodeDocument, NodeGraph } from '@cognidoc/contracts';
import type { DependencyGraph, EntityNode, EntityRelation, FileRepresentation } from '../../types';
import { computeTopology, indexComponentsByFile } from '../graph/topology';
import type { ProjectStructure } from '../orchestration/run/structure';
import type { Context } from './context';
import { usageContext } from './usage';

/** Для быстрого индекса достаточно объявления и проверяемых фактов дерева.
 * Не переносим значения настроек и тела функций в карточку или общий обзор. */
export function describeStructure(node: AtomicNode, ctx: Context): NodeDocument {
  const sources = new Set([node.id]);
  const qualified = (item: AtomicNode) => (item.owner ? item.owner + '.' : '') + item.name;
  const lines: string[] = [];
  if (node.kind === 'файл') {
    const label = ctx.module?.(node).manifestLabel;
    lines.push(label ? 'Пакет ' + label : node.relPath);
    const settings = (ctx.members.get(node.id) ?? [])
      .filter((item) => item.kind === 'настройка')
      .slice(0, 12);
    if (settings.length) {
      lines.push('Ключи настроек — ' + settings.map(qualified).join(', '));
      settings.forEach((item) => sources.add(item.id));
    }
  } else if (node.kind === 'фрагмент') {
    const heading = /\.md$/i.test(node.relPath) && /^#{1,6}\s+(.+)/.exec(node.declaration);
    lines.push(
      heading
        ? 'Раздел ' + heading[1]
        : `Фрагмент ${node.relPath} · строки ${node.fromLine}–${node.toLine}`,
    );
  } else {
    lines.push(node.kind + ' ' + qualified(node));
  }
  const calls = new Set<string>();
  const callers = new Set<string>();
  for (const { edge, node: other, incoming } of ctx.neighbours.get(node.id) ?? []) {
    if (edge.kind !== 'calls' || other.test || other.kind === 'фрагмент') continue;
    const group = incoming ? callers : calls;
    if (group.size >= 3 || group.has(qualified(other))) continue;
    group.add(qualified(other));
    sources.add(other.id);
  }
  if (calls.size) lines.push('Вызывает ' + [...calls].join(', '));
  if (callers.size) lines.push('Вызовы из ' + [...callers].join(', '));
  return {
    id: node.id,
    source: 'structure',
    sources: [...sources],
    significance: 'standalone',
    description: lines.join('. '),
    questions: [],
  };
}

/** Для компактной публикации сохраняем все адреса, необходимые для проверки документации. */
export function compactGraph(graph: NodeGraph, ctx: Context): NodeGraph {
  const keep = new Set<string>();
  for (const signal of graph.anomalies ?? [])
    for (const item of signal.evidence) keep.add(item.nodeId);
  for (const doc of graph.documentation) {
    keep.add(doc.id);
    doc.sources.forEach((id) => keep.add(id));
    doc.answers?.forEach((a) => a.sources.forEach((id) => keep.add(id)));
  }
  for (const edge of graph.hypotheses) {
    keep.add(edge.from);
    if (edge.to) keep.add(edge.to);
    edge.candidates?.forEach((id) => keep.add(id));
    edge.evidence.forEach((e) => keep.add(e.nodeId));
  }
  graph.interfaces?.forEach((e) => keep.add(e.nodeId));
  for (const link of graph.testLinks ?? []) {
    keep.add(link.productionId);
    keep.add(link.testId);
  }
  for (const edge of graph.explicit) {
    if (edge.kind === 'imports' || edge.kind === 'exports') {
      keep.add(edge.from);
      if (edge.to) keep.add(edge.to);
      for (const item of edge.bindings ?? []) if (item.to) keep.add(item.to);
      for (const id of edge.candidates ?? []) keep.add(id);
    }
  }
  for (const id of keep) {
    const node = ctx.byId.get(id);
    const parent = node?.parentId;
    if (node?.aggregateOf) keep.add(node.aggregateOf);
    if (parent) keep.add(parent);
  }
  return {
    ...graph,
    nodes: graph.nodes.filter((n) => keep.has(n.id)),
    explicit: graph.explicit.filter(
      (e) =>
        keep.has(e.from) &&
        (!e.to || keep.has(e.to)) &&
        (e.candidates ?? []).every((id) => keep.has(id)),
    ),
  };
}

function relation(node: AtomicNode, usages: EntityRelation['usages']): EntityRelation {
  const { name, relPath, fromLine, toLine, declaration } = node;
  return {
    name,
    relPath,
    fromLine,
    toLine,
    declaration,
    usages,
  };
}

/** Ранний граф импортов содержит эвристические совпадения. На страницы идут только разрешённые цели. */
export function projectPages(
  graph: NodeGraph,
  ctx: Context,
  original: ProjectStructure,
): {
  structure: ProjectStructure;
  representations: Map<string, FileRepresentation>;
} {
  const files = Array.from(original.fileById.values()).filter((file) => !file.isBinary);
  const links: DependencyGraph = {
    ...original.graph,
    edges: [],
    dependencies: new Map(),
    dependents: new Map(),
  };
  for (const file of files) {
    links.dependencies.set(file.id, new Set());
    links.dependents.set(file.id, new Set());
  }
  const entries = new Map<string, EntityNode>();
  const byPath = new Map<string, EntityNode[]>();
  for (const doc of graph.documentation) {
    const node = ctx.byId.get(doc.id)!;
    const { id, relPath, name, owner, kind, fromLine, toLine, declaration } = node;
    const parent = doc.contextOf ? ctx.byId.get(doc.contextOf) : undefined;
    const description = parent
      ? 'В составе ' + parent.name + ' — ' + doc.description
      : doc.description;
    const entry: EntityNode = {
      id,
      relPath,
      name,
      owner,
      kind,
      fromLine,
      toLine,
      declaration,
      description,
      dependencies: [],
      dependents: [],
      selfDescriptveness: doc.source === 'structure' ? 0 : 1,
    };
    entries.set(id, entry);
    if (!byPath.has(relPath)) byPath.set(relPath, []);
    byPath.get(relPath)!.push(entry);
  }
  // Страницы показывают одну пару сущностей со всеми местами использования.
  // В явном графе каждое ребро, включая несколько вызовов в строке, остаётся отдельно.
  const pairs = new Map<string, { usages: EntityRelation['usages']; seen: Set<number> }>();
  for (const edge of graph.explicit) {
    if (edge.status !== 'resolved' || !edge.to || edge.kind === 'contains') continue;
    const from = ctx.byId.get(edge.from)!;
    const to = ctx.byId.get(edge.to)!;
    if (from.external || to.external) continue;
    const left = original.fileByPath.get(from.relPath)!;
    const right = original.fileByPath.get(to.relPath)!;
    if (left.id !== right.id && !links.dependencies.get(left.id)!.has(right.id)) {
      links.edges.push({
        from: left.id,
        to: right.id,
        specifier: edge.reference,
        status: 'resolved',
      });
      links.dependencies.get(left.id)!.add(right.id);
      links.dependents.get(right.id)!.add(left.id);
    }
    if (edge.kind === 'exports' || edge.kind === 'imports') continue;
    if (from.test && !to.test) continue;
    if (!entries.has(from.id) && !entries.has(to.id)) continue;
    const key = from.id + ':' + to.id;
    let pair = pairs.get(key);
    if (!pair) {
      pair = { usages: [], seen: new Set() };
      pairs.set(key, pair);
      entries.get(from.id)?.dependencies.push(relation(to, pair.usages));
      entries.get(to.id)?.dependents.push(relation(from, pair.usages));
    }
    for (const item of usageContext(edge, from, ctx)) {
      if (pair.seen.has(item.line)) continue;
      pair.seen.add(item.line);
      pair.usages.push({ relPath: from.relPath, ...item });
    }
  }
  const topology = computeTopology(
    files.map((file) => file.id),
    links,
  );
  const structure = {
    ...original,
    graph: links,
    topology,
    componentByFile: indexComponentsByFile(topology),
    cycles: topology.components.filter((c) => c.isCycle),
  };
  const representations = new Map<string, FileRepresentation>();
  for (const component of topology.components) {
    const relPaths = component.fileIds.map((id) => original.fileById.get(id)!.relPath);
    const nodes = relPaths.flatMap((path) => byPath.get(path) ?? []);
    const responsibilities = nodes.map((n) => n.name + ' — ' + n.description);
    for (const path of relPaths) {
      const owner = ctx.byName.get(path)?.find((node) => node.kind === 'файл' && !node.external);
      const members = owner && ctx.members.get(owner.id);
      if (members?.length) {
        const names = members
          .slice(0, 8)
          .map((n) => n.name.slice(0, 60))
          .join(', ');
        responsibilities.push(
          `В составе ${path} (${members.length}) — ${names}${members.length > 8 ? '…' : ''}`,
        );
      }
    }
    representations.set(component.id, {
      componentId: component.id,
      relPaths,
      title: '',
      purpose: responsibilities.slice(0, 3).join('\n'),
      responsibilities,
      entities: nodes.map((n) => n.name),
      claims: [],
      confidence: 0,
      openQuestions: [],
      nodes,
    });
  }
  return { structure, representations };
}
