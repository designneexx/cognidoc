import type { ChatEvent } from './chat';

export type ResearchGraphNode = {
  id: string;
  path: string;
  order: number;
  round: number;
  stage: 'source' | 'documentation' | 'cache';
  /** Собственные строки файла на момент чтения. У старых ответов поля нет. */
  codeLines?: number;
  description: string;
  descriptionKind?: 'pending' | 'metadata' | 'analysis' | 'research';
  /** Кандидаты сохраняются, но ребро видно только после чтения обеих сторон. */
  dependencies?: { path: string; reason: string }[];
  findings?: string[];
};
export type ResearchGraphEdge = {
  source: string;
  target: string;
  kind: 'sequence' | 'dependency';
  reason?: string;
};
export type AnswerResearchGraph = { nodes: ResearchGraphNode[]; edges: ResearchGraphEdge[] };
type GraphEvent = Extract<ChatEvent, { type: 'reading' | 'research-file' | 'research' }>;

function pathOf(path: string): string {
  return path.replaceAll('\\', '/').replace(/^\.\//, '');
}

function links(nodes: ResearchGraphNode[]): ResearchGraphEdge[] {
  const known = new Set(nodes.map((node) => node.id));
  const sequence: ResearchGraphEdge[] = nodes.slice(1).map((node, index) => ({
    source: nodes[index]!.id,
    target: node.id,
    kind: 'sequence',
    reason: 'Порядок первого чтения',
  }));
  const dependencies: ResearchGraphEdge[] = nodes.flatMap((node) =>
    (node.dependencies ?? [])
      .filter((dependency) => dependency.path !== node.id && known.has(dependency.path))
      .map((dependency) => ({
        source: node.id,
        target: dependency.path,
        kind: 'dependency' as const,
        reason: dependency.reason,
      })),
  );
  return [...sequence, ...dependencies];
}

function withFinding(
  graph: AnswerResearchGraph,
  event: Extract<GraphEvent, { type: 'research' }>,
): AnswerResearchGraph {
  if (event.kind !== 'finding' || !event.note.trim()) return graph;
  const paths = new Set(event.paths.map(pathOf));
  const nodes = graph.nodes.map((node) => {
    if (!paths.has(node.path) || node.findings?.includes(event.note)) return node;
    return { ...node, findings: [...(node.findings ?? []), event.note] };
  });
  return { nodes, edges: graph.edges };
}

/** Поток строит граф из фактических чтений, не из поиска и не из всего проекта. */
export function recordResearchGraph(
  current: AnswerResearchGraph | undefined,
  event: GraphEvent,
): AnswerResearchGraph {
  const graph = current ?? { nodes: [], edges: [] };
  if (event.type === 'research') return withFinding(graph, event);
  if (
    event.type === 'reading' &&
    (event.source.state === 'missing' ||
      event.source.state === 'unreadable' ||
      (event.source.state === 'capped' && !event.source.chars))
  )
    return graph;
  const path = pathOf(event.path);
  if (!path) return graph;
  const previous = graph.nodes.find((node) => node.path === path);
  const lines = event.type === 'reading' ? event.source.codeLines : event.codeLines;
  const measured = lines !== undefined && Number.isSafeInteger(lines) && lines >= 0;
  if (event.type === 'reading' && previous && (!measured || lines === previous.codeLines))
    return graph;
  const original: ResearchGraphNode = previous ?? {
    id: path,
    path,
    order: graph.nodes.length + 1,
    round: 0,
    stage: 'source',
    descriptionKind: 'pending',
    description: 'Исходник прочитан. Описание по результатам исследования ещё не получено.',
  };
  const node = measured ? { ...original, codeLines: lines } : original;
  const updated =
    event.type === 'research-file'
      ? {
          ...node,
          round: node.round || event.round,
          stage: event.stage,
          description:
            node.descriptionKind === 'research' && event.descriptionKind !== 'research'
              ? node.description
              : event.description,
          descriptionKind:
            node.descriptionKind === 'research' && event.descriptionKind !== 'research'
              ? node.descriptionKind
              : event.descriptionKind,
          dependencies: [
            ...new Map(
              event.edges
                .filter((edge) => pathOf(edge.from) === path)
                .map((edge) => [pathOf(edge.to), { path: pathOf(edge.to), reason: edge.reason }]),
            ).values(),
          ],
        }
      : node;
  const nodes = previous
    ? graph.nodes.map((node) => (node.id === path ? updated : node))
    : [...graph.nodes, updated];
  return { nodes, edges: links(nodes) };
}
