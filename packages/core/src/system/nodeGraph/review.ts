import type { NodeGraph, NodeHypothesis } from '@cognidoc/contracts';
import { relationCritic } from '../../authors/nodeGraph';
import { consultOrFallback } from '../../authors/types';
import type { ClaimVerdict } from '../../types';
import { phase } from '../io/logger';
import { canAfford } from '../orchestration/convergence';
import type { RunContext } from '../orchestration/run/context';
import { runPool } from '../orchestration/scheduler';
import { address, fingerprint, type Context } from './context';
import { reviewRelation } from './relations';

async function check(run: RunContext, ctx: Context, edge: NodeHypothesis): Promise<NodeHypothesis> {
  if (!canAfford(run.budget, 1)) return edge;
  const nodes = [...new Set([edge.from, edge.to!, ...edge.evidence.map((e) => e.nodeId)])].map(
    (id) => ctx.byId.get(id)!,
  );
  const decision = await consultOrFallback(
    run.author,
    relationCritic,
    {
      edge,
      ceiling: reviewRelation(edge, { status: 'supported', checkedBy: 'critic', reason: '' })
        .confidence,
      fingerprint: fingerprint(run, nodes),
      endpoints: nodes.map((n) => address(n) + (n.external ? ' (внешние данные)' : '')),
    },
    { assessment: 'unverified', reason: 'Проверка Критика не состоялась.' },
  );
  const status = decision.assessment;
  const verdict: ClaimVerdict = {
    status:
      decision.reason.trim() &&
      (status === 'supported' || status === 'refuted' || status === 'insufficient_evidence')
        ? status
        : 'unverified',
    reason: decision.reason.trim() || 'Нет объяснения оценки.',
    checkedBy: 'critic',
  };
  return reviewRelation(edge, verdict);
}

export async function reviewHypotheses(
  run: RunContext,
  graph: NodeGraph,
  ctx: Context,
): Promise<void> {
  const candidates = graph.hypotheses
    .filter((edge) => edge.to && edge.status !== 'refuted')
    .sort(
      (a, b) =>
        Number(b.evidence.some((e) => e.direction === 'contradict')) -
          Number(a.evidence.some((e) => e.direction === 'contradict')) ||
        b.confidence - a.confidence,
    );
  const selected = run.config.dryRun
    ? []
    : candidates.slice(0, Math.max(0, run.config.verifyClaimLimit));
  phase(4, 'Критик — основания гипотез и противоречия');
  const results = await runPool(
    selected,
    run.config.concurrency,
    (edge) => check(run, ctx, edge),
    run.author.signal,
  );
  const byId = new Map(results.flatMap((r) => (r.ok ? [[r.value.id, r.value] as const] : [])));
  const reviewed = graph.hypotheses.map((edge) => byId.get(edge.id) ?? edge);
  const unchecked = reviewed.filter(
    (edge) => edge.to && (!edge.verdict || edge.verdict.status === 'unverified'),
  );
  if (unchecked.length)
    graph.limitations.push('Без проверки Критиком осталось гипотез — ' + unchecked.length + '.');
  if (
    results.some((r) => !r.ok) ||
    (!run.config.dryRun && selected.length && !canAfford(run.budget, 1) && unchecked.length)
  )
    run.failures.push('critic: проверка неполна');
  run.artifacts.write('09-node-verification', reviewed);
  graph.hypotheses = reviewed.filter((edge) => edge.status !== 'refuted');
}
