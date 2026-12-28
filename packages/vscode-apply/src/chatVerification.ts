export type SourceFragment = {
  quote: string;
  path: string;
  fromLine: number;
  toLine: number;
};

export type Evidence = SourceFragment & {
  claim: string;
  reason: string;
  additional?: SourceFragment[];
};

export type SuggestedRead = { path: string; fromLine?: number; toLine?: number };

export type AnswerVerification = {
  status: 'sufficient' | 'unknown' | 'insufficient' | 'not_assessed';
  reason: string;
  explanation: string;
  confirmed: Evidence[];
  refuted: Evidence[];
  unresolved: string[];
  continuation?: string;
  basis?: (SourceFragment & { kind: 'answer' | 'review'; observation?: string })[];
  details?: {
    covered?: { question: string; claim: string }[];
    questions: string[];
    claims: string[];
    limits: string[];
    citations: string[];
    checked: number;
    followUps: string[];
    read?: SuggestedRead[];
  };
};

function text(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim();
}

function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(text);
}

function fragment(item: SourceFragment) {
  return (
    text(item?.quote) &&
    text(item.path) &&
    Number.isSafeInteger(item.fromLine) &&
    item.fromLine > 0 &&
    Number.isSafeInteger(item.toLine) &&
    item.toLine >= item.fromLine
  );
}

/** Не возвращаем в запрос произвольные поля из общей истории. */
function readTargets(value: unknown): SuggestedRead[] | undefined {
  if (!Array.isArray(value) || value.length > 6) return;
  const targets: SuggestedRead[] = [];
  for (const item of value) {
    if (!text(item?.path) || item.path.length > 400 || /\p{Cc}/u.test(item.path)) return;
    const { path, fromLine, toLine } = item;
    if (fromLine === undefined && toLine === undefined) targets.push({ path });
    else if (
      Number.isSafeInteger(fromLine) &&
      Number.isSafeInteger(toLine) &&
      fromLine > 0 &&
      toLine >= fromLine &&
      toLine - fromLine < 200
    )
      targets.push({ path, fromLine, toLine });
    else return;
  }
  return targets;
}

function evidence(item: Evidence) {
  return (
    fragment(item) &&
    text(item.claim) &&
    text(item.reason) &&
    (item.additional === undefined ||
      (Array.isArray(item.additional) && item.additional.every(fragment)))
  );
}

/** Для старых записей достаточно сводного unresolved. Сбой отчёта не скрывает ответ. */
export function readVerification(value: unknown): AnswerVerification | undefined {
  const report = value as AnswerVerification;
  if (!['sufficient', 'unknown', 'insufficient', 'not_assessed'].includes(report?.status)) return;
  const {
    status,
    reason,
    explanation,
    confirmed,
    refuted,
    unresolved,
    basis,
    details,
    continuation,
  } = report;
  if (
    !text(reason) ||
    !text(explanation) ||
    !Array.isArray(confirmed) ||
    !confirmed.every(evidence) ||
    !Array.isArray(refuted) ||
    !refuted.every(evidence) ||
    !strings(unresolved) ||
    (basis !== undefined &&
      (!Array.isArray(basis) ||
        !basis.every(
          (item) =>
            fragment(item) &&
            (item.kind === 'answer' || item.kind === 'review') &&
            (item.observation === undefined || text(item.observation)),
        ))) ||
    (details !== undefined &&
      (!Number.isSafeInteger(details?.checked) ||
        details.checked < 0 ||
        (details.covered !== undefined &&
          (!Array.isArray(details.covered) ||
            !details.covered.every((item) => text(item?.question) && text(item.claim)))) ||
        !strings(details.questions) ||
        !strings(details.claims) ||
        !strings(details.limits) ||
        !strings(details.citations) ||
        !strings(details.followUps)))
  )
    return;
  return {
    status,
    reason,
    explanation,
    confirmed,
    refuted,
    unresolved,
    basis,
    ...(text(continuation) && continuation.length <= 120_000 && { continuation }),
    ...(details && { details: { ...details, read: readTargets(details.read) } }),
  };
}

/** Видимый ответ сохраняется целиком. Спорные фрагменты не подкрепляем повтором в истории. */
export function historyText(content: string, report?: AnswerVerification): string {
  if (
    !report ||
    !(report.refuted.length || report.details?.citations.length || report.details?.claims.length)
  )
    return content;
  return report.confirmed.map((item) => item.claim).join('\n\n');
}

/** Старые ответы не содержали готового задания на дочитывание. */
export function nextQuestion(topic: string, report?: AnswerVerification, open: string[] = []) {
  if (report?.continuation) return report.continuation;
  const missing = report?.details?.questions ?? open;
  const questions = [...new Set(missing.map((item) => item.trim()).filter(Boolean))].slice(0, 12);
  return [
    'Продолжи исследование по вопросу «' + topic.slice(0, 1600) + '».',
    'Дочитай недостающие исходники и проверь выводы по коду. Укажи, что осталось неизвестным.',
    ...questions.map((item) => '• ' + item.slice(0, 600)),
  ].join('\n');
}
