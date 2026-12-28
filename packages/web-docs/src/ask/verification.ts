export type ContinuationRead = {
  path: string;
  fromLine?: number;
  toLine?: number;
};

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
    read?: ContinuationRead[];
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

function evidence(item: Evidence) {
  return (
    fragment(item) &&
    text(item.claim) &&
    text(item.reason) &&
    (item.additional === undefined ||
      (Array.isArray(item.additional) && item.additional.every(fragment)))
  );
}

/** В следующий запрос возвращаются только адреса из отчёта, без посторонних полей. */
function readTargets(value: unknown): ContinuationRead[] | undefined {
  if (!Array.isArray(value) || value.length > 6) return;
  const targets: ContinuationRead[] = [];
  for (const item of value) {
    if (!text(item?.path) || item.path.length > 400 || /\p{Cc}/u.test(item.path)) return;
    const { path, fromLine, toLine } = item;
    const start = fromLine ?? 1;
    if (fromLine !== undefined && (!Number.isSafeInteger(fromLine) || fromLine < 1)) return;
    if (
      toLine !== undefined &&
      (!Number.isSafeInteger(toLine) || toLine < start || toLine - start >= 200)
    )
      return;
    targets.push({ path, fromLine, toLine });
  }
  return targets;
}

/** Для старых записей достаточно сводного unresolved. Сбой отчёта не скрывает ответ. */
export function readVerification(value: unknown): AnswerVerification | undefined {
  const report = value as AnswerVerification;
  if (!['sufficient', 'unknown', 'insufficient', 'not_assessed'].includes(report?.status)) return;
  const { status, reason, explanation, confirmed, refuted, unresolved, basis, details } = report;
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
  const continuation = report.continuation;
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
