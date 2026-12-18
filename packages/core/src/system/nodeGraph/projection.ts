import type { AtomicNode, NodeGraph } from '@cognidoc/contracts';
import type { DependencyGraph, EntityNode, EntityRelation, FileRepresentation } from '../../types';
import { computeTopology, indexComponentsByFile } from '../graph/topology';
import type { ProjectStructure } from '../orchestration/run/structure';
import type { Context } from './context';

/** Для компактной публикации сохраняем все адреса, необходимые для проверки документации. */
export function compactGraph(graph: NodeGraph, ctx: Context): NodeGraph {
  const keep = new Set<string>();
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
  for (const id of keep) {
    const parent = ctx.byId.get(id)?.parentId;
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

function relation(node: AtomicNode, from: AtomicNode, line: number): EntityRelation {
  const { name, relPath, fromLine, toLine, declaration } = node;
  return {
    name,
    relPath,
    fromLine,
    toLine,
    declaration,
    usages: [{ relPath: from.relPath, line, text: from.declaration }],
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
    entries.get(from.id)?.dependencies.push(relation(to, from, edge.line));
    entries.get(to.id)?.dependents.push(relation(from, from, edge.line));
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
