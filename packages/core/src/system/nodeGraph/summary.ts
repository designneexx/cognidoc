import type { NodeGraph } from '@cognidoc/contracts';
import { synthesistSpec } from '../../authors/synthesist';
import { consult } from '../../authors/types';
import type { SynthesisNode } from '../../types';
import { phase } from '../io/logger';
import { canAfford } from '../orchestration/convergence';
import type { RunContext } from '../orchestration/run/context';
import { runPool } from '../orchestration/scheduler';
import type { Context } from './context';

const LIMIT = 24;

/** Только после проверки. В обзоре явно отделяем гипотезы от фактов из кода. */
export function interactionSummary(graph: NodeGraph): string {
  const entries = graph.hypotheses
    .filter((edge) => edge.status !== 'refuted')
    .sort((a, b) => b.confidence - a.confidence)
    .slice(0, 8);
  if (!entries.length) return '';
  const labels = {
    supported: 'есть основания',
    insufficient_evidence: 'недостаточно данных',
    ambiguous: 'несколько возможных целей',
    unresolved: 'цель не установлена',
    unverified: 'проверка не выполнена',
    refuted: 'опровергнуто',
  };
  const lines = entries.map((edge) => {
    const sources = edge.evidence
      .slice(0, 3)
      .map((item) => item.projectId + '/' + item.relPath + ':' + item.fromLine);
    const conflict = edge.evidence.some((item) => item.direction === 'contradict');
    const detail = edge.detail.replace(/[\r\n`]/g, ' ').slice(0, 180);
    return (
      '- ' +
      edge.type +
      ' `' +
      detail +
      '` — ' +
      labels[edge.status] +
      (conflict ? ', есть противоречие' : '') +
      ' (' +
      edge.confidence +
      '). ' +
      sources.join(', ')
    );
  });
  if (entries.length < graph.hypotheses.length)
    lines.push('', 'Все гипотезы и основания оценок доступны в `nodeGraph.hypotheses`.');
  return '\n\n## Гипотезы о взаимодействии\n\n' + lines.join('\n');
}

/** Сначала по одному узлу каждого пути. В короткий обзор попадут разные части проекта. */
function sample(nodes: SynthesisNode[]): SynthesisNode[] {
  const byPath = new Map<string, SynthesisNode>();
  for (const node of nodes) if (!byPath.has(node.groupName)) byPath.set(node.groupName, node);
  const ordered = [...new Set([...byPath.values(), ...nodes])];
  return Array.from({ length: LIMIT }, (_, i) => ordered[Math.floor((i * ordered.length) / LIMIT)]);
}

export async function summarize(
  run: RunContext,
  graph: NodeGraph,
  ctx: Context,
): Promise<SynthesisNode[]> {
  const selected = graph.documentation.filter((doc) => doc.significance === 'standalone');
  const details = new Map<string, string[]>();
  for (const doc of graph.documentation) {
    if (!doc.contextOf) continue;
    if (!details.has(doc.contextOf)) details.set(doc.contextOf, []);
    details.get(doc.contextOf)!.push(doc.description);
  }
  let nodes: SynthesisNode[] = (selected.length ? selected : graph.documentation).map((doc) => {
    const n = ctx.byId.get(doc.id)!;
    return {
      id: n.id,
      level: 0,
      groupName: n.relPath,
      title: n.name,
      summary: doc.description.slice(0, 600),
      coveredPaths: [n.relPath],
      keyPoints: [
        ...(doc.answers ?? [])
          .filter((a) => !doc.description.slice(0, 600).includes(a.answer))
          .map((a) => a.answer),
        ...(details.get(n.id) ?? []),
      ]
        .slice(0, 3)
        .map((t) => t.slice(0, 240)),
      constraints: doc.questions.slice(0, 2),
    };
  });
  phase(9, 'Обзор значимых узлов');
  while (nodes.length > LIMIT) {
    const batches = Array.from({ length: Math.ceil(nodes.length / 12) }, (_, i) =>
      nodes.slice(i * 12, i * 12 + 12),
    );
    if (
      run.config.mode === 'fast' ||
      run.config.dryRun ||
      !canAfford(run.budget, batches.length + 4)
    ) {
      graph.limitations.push(
        'В обзоре приведена выборка узлов. Остальные описания доступны в графе.',
      );
      return sample(nodes);
    }
    const results = await runPool(
      batches,
      run.config.concurrency,
      async (parts) => {
        const level = parts[0].level + 1;
        const coveredPaths = [...new Set(parts.flatMap((p) => p.coveredPaths))];
        const groupName = coveredPaths.slice(0, 3).join(', ');
        const value = await consult(run.author, synthesistSpec, {
          groupName,
          level,
          parts,
          charBudget: run.config.synthesisCharBudget,
        });
        return {
          ...value,
          id: 'nodes-' + level + '-' + parts[0].id,
          level,
          groupName,
          coveredPaths,
          summary: value.summary.slice(0, 900),
          keyPoints: value.keyPoints.slice(0, 3),
        };
      },
      run.author.signal,
    );
    if (results.some((result) => !result.ok)) {
      graph.limitations.push('Синтез неполный. В обзор вошла выборка узлов.');
      return sample(nodes);
    }
    nodes = results.flatMap((result) => (result.ok ? [result.value] : []));
  }
  return nodes;
}
