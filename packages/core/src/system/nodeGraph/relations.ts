import type {
  AtomicNode,
  ExplicitRelation,
  NodeEvidence,
  NodeHypothesis,
} from '@cognidoc/contracts';
import type { ClaimVerdict } from '../../types';
import { matchSites } from '../graph/boundary';
import { citation, hypothesis, score } from './evidence';
import { gatherSignals, type Signal } from './researchers';
import { familyOf, importedSignals, publicSignals } from './researchersInterfaces';

type Texts = ReadonlyMap<string, string>;
type Index = ReadonlyMap<string, AtomicNode>;
type Proposal = {
  from: string;
  to: string;
  type: string;
  detail: string;
  fromLine: number;
  toLine: number;
};

/** Ссылки модели принимаются только на два известных узла и реальные строки этих узлов. */
export function proposedRelation(
  input: Proposal,
  nodes: Index,
  texts: Texts,
  previous: Iterable<NodeHypothesis> = [],
): NodeHypothesis | undefined {
  const from = nodes.get(input.from);
  const to = nodes.get(input.to);
  if (!from || !to || from === to || (from.external && to.external) || !input.detail.trim()) return;
  const read = (node: AtomicNode, line: number) =>
    citation(node, texts.get(node.id)?.split('\n') ?? [], line, 'LLM', input.detail, 'weak');
  const left = read(from, input.fromLine);
  const right = read(to, input.toLine);
  if (!left || !right) return;
  // Смена названия или типа при тех же основаниях не открывает исследование
  // заново. Это касается и опровергнутых связей до фильтра публикации.
  for (const old of previous) {
    if (!old.to) continue;
    const cited = (item: NodeEvidence) =>
      old.evidence.some(
        (prior) =>
          prior.origin === item.origin &&
          prior.fromLine <= item.fromLine &&
          item.fromLine <= prior.toLine,
      );
    if (cited(left) && cited(right)) return;
  }
  const type = familyOf(input.type);
  return hypothesis({
    from: from.id,
    to: to.id,
    type,
    detail: input.detail,
    basis: 'path-string',
    evidence: [left, right],
  });
}

export function reviewRelation(edge: NodeHypothesis, verdict: ClaimVerdict): NodeHypothesis {
  if (edge.status === 'refuted') return edge;
  return score(edge, verdict);
}

function dynamicImport(
  edge: ExplicitRelation,
  nodes: Index,
  texts: Texts,
): NodeHypothesis | undefined {
  const from = nodes.get(edge.from);
  if (!from || from.external) return;
  const detail = edge.reference;
  const claim = citation(
    from,
    texts.get(from.id)?.split('\n') ?? [],
    edge.line,
    'AST import()',
    detail,
    'strong',
  );
  if (!claim) return;
  const candidates = [...new Set(edge.candidates)].filter((id) => nodes.has(id) && id !== from.id);
  const target = candidates.length === 1 ? nodes.get(candidates[0]) : undefined;
  const lines = target && texts.get(target.id)?.split('\n');
  const first = lines?.findIndex((line) => !!line.trim()) ?? -1;
  const evidence = [claim];
  if (target && lines && first >= 0) {
    const source = citation(
      target,
      lines,
      target.fromLine + first,
      'Кандидат importGraph',
      detail,
      'weak',
    );
    if (source) evidence.push(source);
  }
  return hypothesis({
    from: from.id,
    to: target?.id,
    type: 'dynamic-import',
    detail,
    evidence,
    candidates,
    basis: 'path-string',
  });
}

function interaction(call: Signal, available: Signal[]): NodeHypothesis {
  const verb = call.route?.method;
  const starts = available.filter(
    (target) => target.node.id !== call.node.id && (!call.node.external || !target.node.external),
  );
  const compatible = starts.filter(
    (target) => !verb || !target.route?.method || verb === target.route.method,
  );
  const handlers = compatible.filter((target) => target.role === 'handler');
  const contracts = compatible.filter((target) => target.role === 'contract');
  // Контракт может быть самостоятельным адресатом, только если более конкретной цели нет.
  const possible = handlers.length ? handlers : contracts;
  const candidates = [...new Set(possible.map((item) => item.node.id))];
  const target = candidates.length === 1 ? possible[0] : undefined;
  const detail = call.evidence.detail;
  const evidence = [call.evidence];
  let basis: NodeHypothesis['basis'] = 'protocol';
  if (target) {
    evidence.push(target.evidence);
    if (call.route && target.route) {
      const [match] = matchSites([call.route], [target.route]);
      basis = match?.basis ?? 'path-string';
    }
    if (target.role === 'handler') {
      evidence.push(...contracts.map((item) => item.evidence));
    }
  } else if (candidates.length) {
    evidence.push(...possible.map((item) => item.evidence));
  }
  // Разные методы на одном URL допустимы. Расхождение существенно, только если
  // подходящего метода для этой роли вообще нет.
  for (const role of ['handler', 'contract'] as const) {
    if (compatible.some((item) => item.role === role)) continue;
    for (const other of starts.filter((item) => item.role === role)) {
      evidence.push({
        ...other.evidence,
        direction: 'contradict',
        detail: 'Метод не совпадает с ' + detail,
      });
    }
  }
  return hypothesis({
    from: call.node.id,
    to: target?.node.id,
    type: target?.role === 'contract' ? 'contract' : call.family,
    detail,
    basis,
    evidence,
    ...(candidates.length > 1 ? { candidates } : {}),
  });
}

/** Индекс по протоколу и точному ключу. Общие слова не сопоставляют произвольные узлы. */
export function investigateRelations(
  nodes: readonly AtomicNode[],
  texts: Texts,
  explicit: readonly ExplicitRelation[] = [],
  externalInterfaces: readonly NodeEvidence[] = [],
): { interfaces: NodeEvidence[]; hypotheses: NodeHypothesis[] } {
  const index = new Map(nodes.map((node) => [node.id, node]));
  // В смешанном модуле отбрасываем сигнал теста после выбора узкого владельца.
  // Иначе вызов из тела теста будет повторно найден при чтении всего модуля.
  const signals = gatherSignals(nodes, texts).filter(({ node }) => !node.test);
  const interfaces = publicSignals(signals);
  signals.push(...importedSignals(index, externalInterfaces));
  // У массового события тысячи подписчиков и отправителей. Для фиксации
  // неоднозначности достаточно ограниченной выборки разных адресатов.
  // Роли, HTTP-методы и локальные узлы сохраняют отдельное место в индексе.
  const dispatch = new Map<string, Map<string, Map<string, Signal>>>();
  const key = (site: Signal) => JSON.stringify([site.family, site.key]);
  const results = new Map<string, NodeHypothesis>();
  for (const site of signals) {
    if (site.role === 'call') continue;
    const slot = key(site);
    const bucket = dispatch.get(slot) ?? new Map<string, Map<string, Signal>>();
    const group = JSON.stringify([site.role, site.route?.method, !!site.node.external]);
    const matches = bucket.get(group) ?? new Map<string, Signal>();
    if (matches.size < 12) matches.set(site.node.id, site);
    bucket.set(group, matches);
    dispatch.set(slot, bucket);
  }
  const byKey = new Map(
    [...dispatch].map(([slot, bucket]) => [
      slot,
      [...bucket.values()].flatMap((group) => [...group.values()]),
    ]),
  );
  for (const call of signals) {
    if (call.role !== 'call') continue;
    const targets = byKey.get(key(call)) ?? [];
    if (call.node.external && !targets.some((item) => !item.node.external)) continue;
    const result = interaction(call, targets);
    results.set(result.id, result);
  }
  for (const edge of explicit) {
    if (edge.kind !== 'imports' || edge.form !== 'dynamic' || index.get(edge.from)?.test) continue;
    const found = dynamicImport(edge, index, texts);
    if (found) results.set(found.id, found);
  }
  return { interfaces, hypotheses: [...results.values()] };
}
