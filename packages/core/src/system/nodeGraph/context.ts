import type {
  AtomicNode,
  ExplicitRelation,
  NodeDocument,
  NodeGraph,
  NodeHypothesis,
} from '@cognidoc/contracts';
import { inputTokensForAdaptation } from '../../llm/contextWindow';
import { FileStore } from '../being/fileStore';
import { createFingerprint } from '../io/snapshots';
import type { SourceExcerpt } from '../orchestration/inquiry';
import type { RunContext } from '../orchestration/run/context';
import type { moduleContext } from './moduleContext';
import { scenarioContext } from './scenario';
import type { TestCorpus } from './testCorpus';

export type Neighbour = { node: AtomicNode; edge: ExplicitRelation; incoming: boolean };
export type Context = {
  byId: Map<string, AtomicNode>;
  byName: Map<string, AtomicNode[]>;
  neighbours: Map<string, Neighbour[]>;
  unresolved: Map<string, ExplicitRelation[]>;
  interactions: Map<string, NodeHypothesis[]>;
  snippets: Map<string, string>;
  rows(id: string): string[];
  containers: Set<string>;
  hypotheses: NodeHypothesis[];
  usageLines?: Map<ExplicitRelation, number[]>;
  forwards?: Map<ExplicitRelation, ExplicitRelation[]>;
  module?: ReturnType<typeof moduleContext>;
  known: Map<string, NodeDocument>;
  tests?: TestCorpus;
  moduleSyntax?: Set<string>;
  topology: Map<string, { layer: number; cycle: boolean }>;
  members: Map<string, AtomicNode[]>;
};

function record<T>(map: Map<string, T[]>, key: string, item: T) {
  const entries = map.get(key) ?? [];
  entries.push(item);
  map.set(key, entries);
}

/** Незавершённые привязки и косвенные сигналы не участвуют в обходе подтверждённых рёбер. */
export function indexGraph(
  graph: NodeGraph,
  snippets: Map<string, string>,
  usageLines?: Map<ExplicitRelation, number[]>,
): Context {
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const byName = new Map<string, AtomicNode[]>();
  const neighbours = new Map<string, Neighbour[]>();
  const unresolved = new Map<string, ExplicitRelation[]>();
  const interactions = new Map<string, NodeHypothesis[]>();
  const containers = new Set<string>();
  const rows = new Map<string, string[]>();
  for (const node of graph.nodes) {
    if (node.parentId) containers.add(node.parentId);
    for (const term of new Set([node.name, node.relPath, node.id])) record(byName, term, node);
  }
  for (const edge of graph.explicit) {
    if (edge.kind === 'contains') continue;
    const from = byId.get(edge.from);
    const to = edge.status === 'resolved' && edge.to ? byId.get(edge.to) : undefined;
    if (!to) record(unresolved, edge.from, edge);
    else if (from && to.id !== from.id) {
      record(neighbours, from.id, { node: to, edge, incoming: false });
      record(neighbours, to.id, { node: from, edge, incoming: true });
    }
  }
  const ctx = {
    byId,
    byName,
    neighbours,
    unresolved,
    interactions,
    snippets,
    rows(id: string) {
      let lines = rows.get(id);
      if (!lines) {
        lines = snippets.get(id)?.split('\n') ?? [];
        rows.set(id, lines);
      }
      return lines;
    },
    containers,
    usageLines,
    hypotheses: graph.hypotheses,
    known: new Map(graph.documentation.map((doc) => [doc.id, doc])),
    topology: new Map<string, { layer: number; cycle: boolean }>(),
    members: new Map<string, AtomicNode[]>(),
  };
  indexInteractions(ctx, graph.hypotheses);
  return ctx;
}

export function address(node: AtomicNode): string {
  return [node.projectId, node.relPath, node.owner, node.name, '(' + node.kind + ')', node.id]
    .filter(Boolean)
    .join(' / ');
}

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
  focus?: number,
): SourceExcerpt & { id: string } {
  const content = ctx.snippets.get(node.id) ?? '';
  let start = 0;
  let fromLine = node.fromLine;
  if (focus && content.length > chars && focus > node.fromLine) {
    const lines = ctx.rows(node.id);
    const target = focus - node.fromLine;
    let offset = target;
    let before = 0;
    while (offset > 0 && before + lines[offset - 1].length + 1 < Math.floor(chars / 3))
      before += lines[--offset].length + 1;
    fromLine += offset;
    start = lines.slice(0, offset).reduce((sum, line) => sum + line.length + 1, 0);
  }
  const visible = content.slice(start, start + chars);
  return {
    relPath: node.relPath,
    fromLine,
    toLine: Math.min(node.toLine, fromLine + visible.trimEnd().split('\n').length - 1),
    text:
      FileStore.withLineNumbers(visible, fromLine) +
      (visible.length < content.length ? '\n[… фрагмент …]' : ''),
    why: address(node),
    id: node.id,
  };
}

export function indexInteractions(ctx: Context, edges: NodeHypothesis[]): void {
  ctx.interactions.clear();
  for (const edge of edges) {
    if (edge.status === 'refuted') continue;
    record(ctx.interactions, edge.from, edge);
    if (edge.to) record(ctx.interactions, edge.to, edge);
  }
}

export function promptFor(
  run: RunContext,
  node: AtomicNode,
  ctx: Context,
): ReturnType<typeof scenarioContext> & {
  address: string;
  source: string;
  limitations: string[];
  fingerprint: string;
  limited: boolean;
} {
  const { context, sources, related, consumers, contextLimited } = scenarioContext(run, node, ctx);
  const inputs = sources
    .map((id) => ctx.byId.get(id)!)
    .filter((n) => n.id === node.id || n.kind !== 'файл');
  const raw = ctx.snippets.get(node.id) ?? '';
  const configuredLimit = Math.max(
    1,
    run.config.mode === 'fast' ? Math.min(3000, run.config.chunkChars) : run.config.maxFileChars,
  );
  const inputTokens = inputTokensForAdaptation(run.config, {
    model: run.config.models?.heavy ?? run.config.models?.fast,
  });
  const limit = Number.isFinite(inputTokens)
    ? Math.min(configuredLimit, Math.max(256, Math.floor(inputTokens * 2.5)))
    : configuredLimit;
  const limitations: string[] = [];
  if (contextLimited)
    limitations.push('Контекст частичный. Показана выборка связей или есть неразрешённые цели.');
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
    sources,
    related,
    consumers,
    contextLimited,
    limited: raw.length > limit,
  };
}
