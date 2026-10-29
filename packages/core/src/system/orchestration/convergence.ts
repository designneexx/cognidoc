import type { Config } from '../../config';
import type { Claim, FileNode, FileRepresentation } from '../../types';
import { knownExtensions } from '../graph/adapters';
import type { Budget } from '../io/budget';

/**
 * SystemModel. Когда звать подмогу и когда останавливаться.
 *
 * Прежний прототип останавливался по условию «список неизвестного пуст»,
 * при том что промпт на каждом шаге требовал этот список заполнить.
 * Условие не выполнялось никогда, и цикл всегда отрабатывал все десять
 * итераций подряд. Критерий останова обязан зависеть от того, на что
 * система в самом деле влияет.
 */

const KNOWN_EXTENSIONS = new Set(knownExtensions());

export type EscalationDecision =
  { escalate: false } | { escalate: true; reason: 'низкая уверенность' | 'незнакомый язык' };

/**
 * Звать ли Методолога. Роль дорогая, поэтому условий ровно два, и оба
 * означают, что обычный разбор уже не справился.
 */
export function shouldEscalate(
  config: Config,
  file: FileNode,
  representation: Pick<FileRepresentation, 'confidence'>,
  alreadyEscalated: boolean,
): EscalationDecision {
  if (alreadyEscalated) return { escalate: false };

  if (representation.confidence < config.methodologistThreshold) {
    return { escalate: true, reason: 'низкая уверенность' };
  }

  // Язык, для которого нет адаптера: зависимости не извлечены, значит инженер
  // работает без контекста и вопросы ему нужны тем более.
  if (file.ext && !KNOWN_EXTENSIONS.has(file.ext)) {
    return { escalate: true, reason: 'незнакомый язык' };
  }

  return { escalate: false };
}

/**
 * Хватает ли бюджета на следующую фазу. Оценка грубая и намеренно
 * пессимистичная: остановиться перед фазой честнее, чем оборваться внутри неё,
 * оставив половину результата.
 */
export function canAfford(
  budget: Budget,
  expectedCalls: number,
  avgTokensPerCall = 3_000,
): boolean {
  if (budget.remaining === Infinity) return true;
  return budget.remaining > expectedCalls * avgTokensPerCall;
}

/** Сколько групп запрашивать у классификатора: слишком мелкое дробление ломает синтез. */
export function targetGroupCount(itemCount: number): number {
  if (itemCount <= 4) return Math.max(1, itemCount);
  return Math.max(3, Math.min(12, Math.round(Math.sqrt(itemCount))));
}

export type ClaimCandidate = {
  claim: Claim;
  componentId: string;
  relPaths: string[];
  primacy: number;
};

export type ClaimSelection = {
  selected: ClaimCandidate[];
  /** Сколько отброшено без проверки. Скрывать это нельзя. */
  droppedByLimit: number;
  droppedAsDuplicate: number;
};

/**
 * Отбор утверждений на смысловую проверку.
 *
 * Проверять все — по вызову на каждое — дороже, чем весь остальной разбор:
 * в прогоне на этом проекте инженеры выдали 445 утверждений. Поэтому отбор,
 * и он должен быть детерминированным: суждение о том, какие утверждения
 * важнее, выводится из уверенности автора и первичности элемента, а не
 * из ещё одного обращения к модели.
 *
 * Квота на компоненту нужна, чтобы один разговорчивый файл не занял всю
 * выборку и проверка не выродилась в проверку одного файла.
 */
export function selectClaimsForVerification(
  candidates: ClaimCandidate[],
  limit: number,
  maxPerComponent: number,
): ClaimSelection {
  const seen = new Set<string>();
  let droppedAsDuplicate = 0;

  const unique = candidates.filter((candidate) => {
    const key = candidate.claim.statement.trim().toLowerCase();
    if (seen.has(key)) {
      droppedAsDuplicate++;
      return false;
    }
    seen.add(key);
    return true;
  });

  const score = (candidate: ClaimCandidate): number =>
    candidate.claim.confidence * (0.5 + candidate.primacy);

  const ranked = [...unique].sort((a, b) => score(b) - score(a));

  const perComponent = new Map<string, number>();
  const selected: ClaimCandidate[] = [];

  for (const candidate of ranked) {
    if (selected.length >= limit) break;

    const used = perComponent.get(candidate.componentId) ?? 0;
    if (used >= maxPerComponent) continue;

    perComponent.set(candidate.componentId, used + 1);
    selected.push(candidate);
  }

  return {
    selected,
    droppedByLimit: unique.length - selected.length,
    droppedAsDuplicate,
  };
}
