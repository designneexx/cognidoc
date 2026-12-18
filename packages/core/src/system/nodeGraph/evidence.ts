import type { AtomicNode, NodeEvidence, NodeHypothesis } from '@cognidoc/contracts';
import type { ClaimVerdict } from '../../types';
import { createFingerprint } from '../io/snapshots';
import { confidenceForBasis } from '../orchestration/run/boundary';

/** Координаты абсолютны даже при анализе фрагмента. Модель не поставляет цитаты. */
export function citation(
  node: AtomicNode,
  lines: readonly string[],
  line: number,
  method: string,
  detail: string,
  reliability: NodeEvidence['reliability'],
  end: number = line,
): NodeEvidence | undefined {
  const base = node.fromLine;
  const offset = line - base;
  if (
    !Number.isInteger(line) ||
    line < node.fromLine ||
    line > node.toLine ||
    !lines[offset]?.trim()
  )
    return;
  const toLine = Math.min(node.toLine, base + lines.length - 1, end);
  const excerpt = lines
    .slice(offset, toLine - base + 1)
    .join('\n')
    .trim()
    .slice(0, 500);
  return {
    nodeId: node.id,
    projectId: node.projectId,
    relPath: node.relPath,
    fromLine: line,
    toLine,
    // Повторный разбор, другой диапазон и другая роль не дают нового источника.
    origin: JSON.stringify([node.projectId, node.relPath]),
    method,
    detail,
    reliability,
    direction: 'support',
    excerpt,
  };
}

type Input = Pick<
  NodeHypothesis,
  'from' | 'to' | 'type' | 'detail' | 'basis' | 'evidence' | 'candidates'
>;

/** Устойчивый ключ гипотезы отделён от содержимого доказательств и результата проверки. */
export function hypothesis(input: Input): NodeHypothesis {
  const { from, to, type, detail } = input;
  const id = createFingerprint({ from, to, type, detail }, 'hypothesis.v1').inputHash;
  return score({ ...input, id, confidence: 0, status: 'unverified', reasons: [] });
}

/** Даже подтверждённая Критиком гипотеза остаётся в своём графе и под потолком основания. */
export function score(edge: NodeHypothesis, verdict?: ClaimVerdict): NodeHypothesis {
  const checked = verdict ? { ...edge, verdict } : edge;
  if (!edge.to) {
    const ambiguous = (edge.candidates?.length ?? 0) > 1;
    return {
      ...checked,
      confidence: 0,
      status: ambiguous ? 'ambiguous' : 'unresolved',
      reasons: [
        ambiguous ? 'Несколько возможных целей, однозначной привязки нет' : 'Цель не найдена',
      ],
    };
  }
  if (verdict?.status === 'refuted') {
    return { ...checked, confidence: 0, status: 'refuted', reasons: [verdict.reason] };
  }
  const positive = edge.evidence.filter((item) => item.direction === 'support');
  const conflict = positive.length < edge.evidence.length;
  const left = positive.find((item) => item.nodeId === edge.from);
  const right = positive.find((item) => item.nodeId === edge.to);
  const independent =
    !!left && !!right && left.origin !== right.origin && left.excerpt !== right.excerpt;
  const corroboration =
    left &&
    right &&
    positive.some(
      (item) =>
        item.reliability === 'strong' &&
        item.origin !== left.origin &&
        item.origin !== right.origin &&
        item.excerpt !== left.excerpt &&
        item.excerpt !== right.excerpt &&
        item.detail === edge.detail,
    );
  const reasons: string[] = [];
  if (conflict) reasons.push('Есть противоречащие свидетельства');
  if (corroboration) reasons.push('Переход отдельно описан в контракте');
  if (!independent) reasons.push('Нет независимых источников с обеих сторон');
  const status =
    conflict || !left || !right ? 'insufficient_evidence' : (verdict?.status ?? 'unverified');
  // Число повторных сообщений от разных авторов намеренно не участвует.
  // Для сильного основания нужны разные источники с обеих сторон.
  let basis =
    left?.reliability === 'strong' && right?.reliability === 'strong'
      ? (edge.basis ?? 'path-string')
      : 'path-string';
  // Отдельный контракт может усилить переход внутри одного файла до уровня
  // протокола. Максимум зарезервирован для двух независимых концов маршрута.
  if (basis === 'route+method' && !independent && corroboration) basis = 'protocol';
  if (conflict) basis = 'path-string';
  const rating = confidenceForBasis(basis, independent || !!corroboration, {
    status: verdict?.status ?? 'unverified',
    reason: verdict?.reason ?? '',
    checkedBy: verdict?.checkedBy ?? 'none',
  });
  reasons.push('Основание — ' + basis, ...rating.because);
  if (verdict) reasons.push(verdict.reason);
  return { ...checked, status, confidence: left && right ? rating.value : 0, reasons };
}
