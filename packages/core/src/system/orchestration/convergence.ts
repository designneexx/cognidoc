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
  riskyUnique: number;
  riskySelected: number;
};

// Эвристика для распределения квоты, не оценка истинности. Границу слова
// задаём явно: стандартная \b не отделяет кириллические слова от пробелов.
const CAUSE =
  /(?:^|[^\p{L}\p{N}_])(?:причин[а-яё]*|из-за|вследствие|потому что|поскольку|привод(?:ит|ят) к|вызыва(?:ет|ют)|обусловлен[а-яё]*|causes?|caused by|because|due to|leads? to|results? in)(?![\p{L}\p{N}_])/iu;
const UNIVERSAL =
  /(?:^|[^\p{L}\p{N}_])(?:всегда|никогда|только|исключительно|любо[а-яё]*|кажд[а-яё]*|все|всё|всех|нет|ни один|нигде|отсутств[а-яё]*|не|без|always|never|only|all|every|no|none|not|without|absent|missing)(?![\p{L}\p{N}_])/iu;
const NUMBER = /(?:^|[^\p{L}\p{N}_])\d+/u;

function claimRisk(statement: string): number {
  return (
    4 * Number(CAUSE.test(statement)) +
    2 * Number(UNIVERSAL.test(statement)) +
    Number(NUMBER.test(statement))
  );
}

/**
 * Отбор утверждений на смысловую проверку.
 *
 * Проверять все — по вызову на каждое — дороже, чем весь остальной разбор:
 * в прогоне на этом проекте инженеры выдали 445 утверждений. Поэтому отбор,
 * и он должен быть детерминированным. Сначала идут утверждения о причинах,
 * абсолютные и отрицательные выводы, численные оценки. При равном риске
 * остаётся прежний порядок по уверенности автора и первичности элемента.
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

  const ranked = unique
    .map((candidate) => ({ candidate, risk: claimRisk(candidate.claim.statement) }))
    .sort((a, b) => b.risk - a.risk || score(b.candidate) - score(a.candidate));

  const perComponent = new Map<string, number>();
  const selected: ClaimCandidate[] = [];

  let riskySelected = 0;
  for (const { candidate, risk } of ranked) {
    if (selected.length >= limit) break;

    const used = perComponent.get(candidate.componentId) ?? 0;
    if (used >= maxPerComponent) continue;

    perComponent.set(candidate.componentId, used + 1);
    selected.push(candidate);
    if (risk > 0) riskySelected++;
  }

  return {
    selected,
    droppedByLimit: unique.length - selected.length,
    droppedAsDuplicate,
    riskyUnique: ranked.filter((item) => item.risk > 0).length,
    riskySelected,
  };
}
