import type { AnomalySignal, AtomicNode, NodeGraph } from '@cognidoc/contracts';
import type { RunContext } from '../orchestration/run/context';
import type { TreeFacts } from './adapters';
import { anomalyEvidence, anomalySignal } from './anomalies';
import type { Context } from './context';
import type { NumericFact } from './numericFacts';

type Example = { caller: AtomicNode; fact: NumericFact };

function signal(target: AtomicNode, examples: Example[], ctx: Context) {
  const higher = examples.find(({ fact }) => fact.result > fact.amount);
  if (!higher) return;
  const lower = examples.find(
    ({ fact }) => fact.amount === higher.fact.amount && fact.result < fact.amount,
  );
  const selected = lower ? [lower, higher] : [higher];
  const traces = selected.map(
    ({ fact }) => `${fact.caller}() → ${fact.callee}(${fact.args.join(', ')}) = ${fact.result}`,
  );
  const { amount, result, cue } = higher.fact;
  return anomalySignal({
    kind: 'arithmetic',
    title: `Вызов ${target.name} увеличивает сумму при упоминании скидки`,
    observation: `Статический расчёт без запуска кода. ${traces.join('. ')}. В ${higher.fact.caller} сумма возрастает с ${amount} до ${result}.`,
    basis: 'naming',
    expectation: `Имя «${cue}» наводит на мысль о скидке. Если речь об итоговой цене после скидки, она не должна превышать исходную.`,
    alternatives: [
      'Возможен расчёт через коэффициент с другой единицей измерения.',
      'Вызовы могут рассчитывать разные показатели. Сумма скидки и цена после скидки различаются.',
    ],
    missing: [
      'Какой параметр задаёт скидку и в каких единицах его передают?',
      'Какой результат ожидается у каждого потребителя по актуальному требованию или тесту?',
    ],
    evidence: [target, ...selected.map((x) => x.caller)].map((node) =>
      anomalyEvidence(node, node.fromLine, node.toLine, ctx.snippets.get(node.id)!, 'observation'),
    ),
  });
}

/** Сравниваем численные примеры только при однозначной связи с одной и той же функцией. */
export function detectArithmeticAnomalies(
  run: Pick<RunContext, 'syntax'>,
  graph: NodeGraph,
  ctx: Context,
): AnomalySignal[] {
  const syntax = run.syntax as typeof run.syntax & { facts?: Map<string, TreeFacts> };
  const signals: AnomalySignal[] = [];
  for (const file of graph.nodes) {
    if (
      file.kind !== 'файл' ||
      file.external ||
      file.incomplete ||
      file.test ||
      ctx.tests?.testFiles.has(file.relPath)
    )
      continue;
    const facts = syntax.facts?.get(file.relPath)?.arithmetic;
    if (!facts?.length) continue;
    const groups = new Map<AtomicNode, Example[]>();
    for (const fact of facts) {
      const caller = ctx.byName
        .get(fact.caller)
        ?.find(
          (node) =>
            node.parentId === file.id &&
            !node.test &&
            !node.incomplete &&
            node.fromLine <= fact.line &&
            node.toLine >= fact.line,
        );
      if (!caller || !ctx.snippets.has(caller.id)) continue;
      const target = ctx.neighbours
        .get(caller.id)
        ?.find(
          ({ node, edge, incoming }) =>
            !incoming &&
            edge.kind === 'calls' &&
            edge.line === fact.line &&
            node.parentId === file.id &&
            node.name === fact.callee &&
            !node.test &&
            !node.incomplete,
        )?.node;
      if (!target || !ctx.snippets.has(target.id)) continue;
      const group = groups.get(target) ?? [];
      group.push({ caller, fact });
      groups.set(target, group);
    }
    for (const [target, group] of groups) {
      const finding = signal(target, group, ctx);
      if (finding) signals.push(finding);
    }
  }
  return signals;
}
