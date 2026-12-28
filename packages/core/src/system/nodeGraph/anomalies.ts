import { createHash } from 'node:crypto';
import type {
  AnomalyEvidence,
  AnomalySignal,
  AtomicNode,
  NodeHypothesis,
} from '@cognidoc/contracts';

function idOf(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 32);
}

/** Идентификатор цитаты не зависит от числа авторов, повторно увидевших тот же текст. */
export function anomalyEvidence(
  node: AtomicNode,
  fromLine: number,
  toLine: number,
  excerpt: string,
  role: AnomalyEvidence['role'],
): AnomalyEvidence {
  const { projectId, relPath, hash: fingerprint } = node;
  return {
    id: idOf([projectId, relPath, fromLine, toLine, fingerprint]),
    projectId,
    nodeId: node.id,
    relPath,
    fromLine,
    toLine,
    role,
    fingerprint,
    excerpt: excerpt.slice(0, 1500),
  };
}

export function anomalySignal(input: Omit<AnomalySignal, 'id'>): AnomalySignal {
  const evidence = [...new Map(input.evidence.map((e) => [e.id, e])).values()];
  const id = idOf([input.kind, evidence.map((e) => e.id).sort(), input.observation]);
  return { ...input, id, evidence };
}

/** Сигнал нужен и при отсутствии цели. Критик связей такие гипотезы не рассматривает. */
export function httpAnomalies(
  hypotheses: NodeHypothesis[],
  nodes: ReadonlyMap<string, AtomicNode>,
): AnomalySignal[] {
  const signals = new Map<string, AnomalySignal>();
  for (const edge of hypotheses) {
    if (edge.type !== 'http' && edge.type !== 'contract') continue;
    const conflicts = edge.evidence.filter((e) => e.direction === 'contradict');
    const request = edge.evidence.find((e) => e.nodeId === edge.from && e.direction === 'support');
    if (!request || !conflicts.length || nodes.get(edge.from)?.external) continue;
    const contract = conflicts.some((item) => /контракт|contract/i.test(item.method));
    const evidence = [
      request,
      conflicts[0]!,
      ...edge.evidence.filter((e) => e.direction === 'support' && e !== request),
      ...conflicts.slice(1),
    ]
      .slice(0, 8)
      .flatMap((item) => {
        const node = nodes.get(item.nodeId);
        if (!node) return [];
        const role =
          item === request
            ? 'observation'
            : item.direction === 'contradict'
              ? 'counterexample'
              : 'context';
        return [anomalyEvidence(node, item.fromLine, item.toLine, item.excerpt, role)];
      });
    if (evidence.length < 2) continue;
    const signal = anomalySignal({
      kind: 'http-method',
      ...(evidence.length < edge.evidence.length && { limited: true }),
      title: 'Разные HTTP-методы · ' + edge.detail,
      observation:
        'Для вызова ' +
        edge.detail +
        ' найден другой метод в ' +
        (contract ? 'описании контракта.' : 'обработчике того же маршрута.'),
      expectation:
        'Клиент, действующий контракт и обработчик должны согласовать метод для одной и той же операции.',
      basis: contract ? 'contract' : 'usage',
      alternatives: [
        'Маршрут может поддерживать несколько операций или версий API.',
        'Шлюз может менять маршрут, а внешний снимок контракта мог устареть.',
      ],
      missing: [
        'Сверить версию контракта, адрес назначения и фактический метод запроса в нужной среде.',
      ],
      evidence,
    });
    signals.set(signal.id, signal);
  }
  return [...signals.values()];
}
