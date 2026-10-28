import type { Claim, ClaimStatus } from '../types';

/**
 * SystemModel. Состояние утверждения и счёт по состояниям.
 *
 * Ни одного обращения к LLM: статус утверждения — не суждение, а результат
 * уже вынесенной проверки, и читать его должен код одинаково во всех местах.
 * Раньше проверенность выражалась принадлежностью к массиву `verified`, из-за
 * чего непроверенное и подтверждённое сливались в одно при первой же передаче
 * между фазами.
 */

/**
 * Статус утверждения, безопасный к отсутствию вердикта.
 *
 * Единственный допустимый способ узнать состояние. Прямое чтение `claim.verdict`
 * даёт `undefined` там, где фаза проверки до утверждения не добралась, и такое
 * `undefined` слишком легко принять за согласие. Здесь оно означает `unverified`.
 */
export function statusOf(claim: Claim): ClaimStatus {
  return claim.verdict?.status ?? 'unverified';
}

/** Утверждение установлено и может быть названо фактом. */
export function isEstablished(claim: Claim): boolean {
  return statusOf(claim) === 'supported';
}

/** Утверждение отвергнуто: в документацию не идёт вовсе. */
export function isRefuted(claim: Claim): boolean {
  return statusOf(claim) === 'refuted';
}

export const STATUS_LABELS: Record<ClaimStatus, string> = {
  supported: 'подтверждено',
  refuted: 'опровергнуто',
  insufficient_evidence: 'недостаточно свидетельств',
  unverified: 'проверка не состоялась',
};

/**
 * Маркеры утверждения о причине.
 *
 * Эвристика по тексту, и точность её не измерена: «чтобы» отмечает и причину
 * («режется на куски, чтобы влезть в контекст»), и простое описание цели вызова.
 * Список вынесен в метрики прогона, чтобы цифру можно было перепроверить,
 * а не принимать на веру.
 */
const WHY_MARKERS = [
  'почему',
  'потому что',
  'причина',
  'из-за',
  'чтобы',
  'иначе',
  'вместо',
  'ради',
  'обусловл',
];

/** Говорит ли утверждение о причине, а не об устройстве. */
export function isWhyClaim(claim: Claim): boolean {
  const text = claim.statement.toLowerCase();
  return WHY_MARKERS.some((marker) => text.includes(marker));
}

export type ClaimMetrics = {
  total: number;
  byStatus: Record<ClaimStatus, number>;
  /** unverified в разбивке: не отбиралось на проверку против сбоя проверки. */
  unverifiedNotSelected: number;
  unverifiedFailed: number;
  /** Попадёт на страницы: всё, кроме опровергнутого. */
  inDocumentation: number;
  /** Названо фактом: только подтверждённое. */
  asEstablishedFact: number;
  /** Отброшено и в документацию не попадёт. */
  dropped: number;
  why: { total: number; supported: number; markers: string[] };
  /**
   * Главный показатель эксперимента: доля утверждений, переживших проверку.
   * Знаменатель — все утверждения авторов, а не только отобранные: иначе
   * показатель улучшается сужением выборки, ничего не меняя по существу.
   */
  survivalRate: number;
};

const EMPTY_BY_STATUS = (): Record<ClaimStatus, number> => ({
  supported: 0,
  refuted: 0,
  insufficient_evidence: 0,
  unverified: 0,
});

export function computeClaimMetrics(claims: Claim[]): ClaimMetrics {
  const byStatus = EMPTY_BY_STATUS();
  let unverifiedNotSelected = 0;
  let unverifiedFailed = 0;
  let whyTotal = 0;
  let whySupported = 0;

  for (const claim of claims) {
    const status = statusOf(claim);
    byStatus[status] += 1;

    if (status === 'unverified') {
      // Не отобранное на проверку и провалившуюся проверку надо различать:
      // первое — цена выборки, второе — отказ механизма.
      if (claim.verdict?.checkedBy === 'none') unverifiedNotSelected += 1;
      else unverifiedFailed += 1;
    }

    if (isWhyClaim(claim)) {
      whyTotal += 1;
      if (status === 'supported') whySupported += 1;
    }
  }

  const total = claims.length;

  return {
    total,
    byStatus,
    unverifiedNotSelected,
    unverifiedFailed,
    inDocumentation: total - byStatus.refuted,
    asEstablishedFact: byStatus.supported,
    dropped: byStatus.refuted,
    why: { total: whyTotal, supported: whySupported, markers: WHY_MARKERS },
    survivalRate: total > 0 ? byStatus.supported / total : 0,
  };
}

/** Строки для консоли: то же, что уходит в артефакт, но человеку. */
export function describeMetrics(metrics: ClaimMetrics): string[] {
  const { byStatus } = metrics;

  return [
    `утверждений всего: ${metrics.total}`,
    `  подтверждено:              ${byStatus.supported}`,
    `  опровергнуто:              ${byStatus.refuted}`,
    `  недостаточно свидетельств: ${byStatus.insufficient_evidence}`,
    `  проверка не состоялась:    ${byStatus.unverified}` +
      ` (не отбиралось ${metrics.unverifiedNotSelected}, сбой ${metrics.unverifiedFailed})`,
    `на страницы попадёт: ${metrics.inDocumentation}, ` +
      `названо фактом: ${metrics.asEstablishedFact}, отброшено: ${metrics.dropped}`,
    `о причинах (why, эвристика): ${metrics.why.total}, из них подтверждено ${metrics.why.supported}`,
    `survival rate: ${(metrics.survivalRate * 100).toFixed(1)}%`,
  ];
}
