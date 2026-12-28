import { assertSameTarget, planTargetSchema } from '@cognidoc/apply';
import type { Binding, SharedTurn } from './chatSync';
import { buildUrl, isRecord, type PlanLink } from './serverClient';

type Diff = { path: string; before: string; after: string };
export type Proposal = { link: PlanLink; diffs: Diff[]; operations: number };
export function strings(value: unknown) {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}
export function stepText(step: unknown) {
  return isRecord(step) ? [step.file, step.title, step.action].filter(Boolean).join(' · ') : '';
}
function plans(turn: SharedTurn) {
  return Array.isArray(turn.plans) ? turn.plans : turn.plan ? [turn.plan] : [];
}
export function targetsOf(messages: SharedTurn[] = []) {
  const known = new Map<string, NonNullable<Binding['target']>>();
  for (const turn of messages)
    for (const plan of plans(turn)) {
      if (!isRecord(plan) || !plan.target) continue;
      const target = planTargetSchema.parse(plan.target);
      known.set(target.galaxyName, target);
    }
  return [...known.values()];
}
function serializePlan(row: unknown, binding: Binding, origin: string) {
  if (
    !isRecord(row) ||
    typeof row.id !== 'string' ||
    !/^[\da-f-]{36}$/i.test(row.id) ||
    !isRecord(row.plan) ||
    !Array.isArray(row.plan.steps) ||
    !Array.isArray(row.plan.operations)
  )
    throw new Error('RAG не вернул план правок.');
  const { plan, id } = row;
  const target = planTargetSchema.optional().parse(row.target);
  if (!binding.world) assertSameTarget(binding.target, target);
  else if (!target || target.universe !== binding.target?.universe)
    throw new Error('Цель плана вне текущей вселенной.');
  assertSameTarget(target, planTargetSchema.optional().parse(plan.target));
  if (target?.rootId === binding.target?.rootId) assertSameTarget(binding.target, target);
  return {
    ...plan,
    id,
    target,
    url: binding.world
      ? typeof row.url === 'string'
        ? row.url
        : undefined
      : buildUrl(origin, id, target),
    summary: String(plan.summary || 'План'),
    report: String(plan.report ?? ''),
    missing: strings(plan.missing),
    diffs: Array.isArray(plan.diffs) ? plan.diffs : [],
    steps: plan.steps as unknown[],
    operations: plan.operations as unknown[],
  };
}

export function completePlans(
  turn: SharedTurn,
  event: Record<string, unknown>,
  binding: Binding,
  origin: string,
) {
  const values = (binding.world && Array.isArray(event.plans) ? event.plans : [event]).map((item) =>
    serializePlan(item, binding, origin),
  );

  if (binding.world) {
    turn.plans = values;
    turn.planCoverage = { partial: !!event.partial, failures: event.failures ?? [] };
  } else turn.plan = values[0];
  turn.content =
    values
      .map((plan) =>
        [plan.target?.galaxyName, plan.summary || plan.report].filter(Boolean).join(' · '),
      )
      .join('\n\n') || 'Планировщик не предложил изменений.';
  return values.reduce((n, plan) => n + plan.steps.length, 0);
}

// В чате видна вся задача, но для предпросмотра выбирается только текущая папка.
// Ссылкам из истории не доверяем. Перед записью URL подтверждает сервер.
export function localProposal(
  turn: SharedTurn,
  binding: Binding,
  origin: string,
): Proposal | undefined {
  if (turn.streaming || turn.error) return;
  for (const plan of plans(turn)) {
    if (
      !isRecord(plan) ||
      typeof plan.id !== 'string' ||
      !/^[\da-f-]{36}$/i.test(plan.id) ||
      !Array.isArray(plan.operations) ||
      !plan.operations.length ||
      !Array.isArray(plan.diffs)
    )
      continue;
    const target = planTargetSchema.optional().parse(plan.target);
    if (binding.world && target?.rootId !== binding.target?.rootId) continue;
    assertSameTarget(binding.target, target);
    const link = {
      id: plan.id,
      summary: String(plan.summary || 'План'),
      target,
      url: buildUrl(origin, plan.id, target),
    };
    const diffs = plan.diffs.filter(
      (d): d is Diff =>
        isRecord(d) &&
        typeof d.path === 'string' &&
        typeof d.before === 'string' &&
        typeof d.after === 'string',
    );
    return { link, diffs, operations: plan.operations.length };
  }
}

export function partialPlan(
  turn: SharedTurn,
  event: Record<string, unknown>,
  binding: Binding,
  origin: string,
) {
  const plan = serializePlan(event, binding, origin);
  if (!plan.target || plan.target.galaxyName !== event.galaxyName)
    throw new Error('Цель полученного плана не совпадает с галактикой.');
  turn.plans = [
    ...plans(turn).filter(
      (item) =>
        isRecord(item) && isRecord(item.target) && item.target.galaxyName !== event.galaxyName,
    ),
    plan,
  ];
}

function failuresOf(coverage: unknown) {
  return isRecord(coverage) && Array.isArray(coverage.failures)
    ? coverage.failures.flatMap((f) => (isRecord(f) ? ['⚠ ' + f.galaxyName + ' · ' + f.error] : []))
    : [];
}

/** После сверки не сдвигаем готовый ответ новыми блоками текста. */
export function reviewContext(turn: SharedTurn) {
  if (!turn.verification) return;
  return {
    summary:
      typeof turn.summary === 'string' && turn.summary !== turn.content ? turn.summary : undefined,
    sources: strings(turn.sources),
    failures: failuresOf(turn.worldResult),
  };
}

export function textOf(turn: SharedTurn) {
  const blocks = Array.isArray(turn.sections)
    ? turn.sections.flatMap((s) => (s && s.body ? ['## ' + s.title + '\n' + s.body] : []))
    : [];
  if (turn.verification && !turn.error)
    return (
      blocks.join('\n\n') || turn.content || (typeof turn.summary === 'string' ? turn.summary : '')
    );
  const sources = strings(turn.sources);
  const messages = plans(turn).flatMap((plan) =>
    isRecord(plan)
      ? [
          [
            isRecord(plan.target) && plan.target.universe,
            isRecord(plan.target) && plan.target.galaxyName,
            plan.summary,
          ]
            .filter(Boolean)
            .join(' · '),
          ...(Array.isArray(plan.steps)
            ? plan.steps.map((item, i) => i + 1 + '. ' + stepText(item))
            : []),
          plan.report,
          strings(plan.missing).length ? 'Не найдено · ' + strings(plan.missing).join(', ') : '',
          Array.isArray(plan.operations) && plan.operations.length
            ? 'Операций · ' + plan.operations.length
            : 'Нет операций для применения.',
        ]
      : [],
  );
  return [
    turn.summary !== turn.content && turn.summary,
    ...(blocks.length ? blocks : [messages.filter(Boolean).join('\n\n') || turn.content]),
    ...failuresOf(turn.planCoverage ?? turn.worldResult),
    sources.length && 'Источники\n' + sources.join('\n'),
    turn.error,
  ]
    .filter(Boolean)
    .join('\n\n');
}

export function advance(turn: SharedTurn, e: Record<string, unknown>) {
  if (e.type === 'world') turn.worldResult = e;
  if (e.type === 'galaxies') turn.galaxies = strings(e.galaxies);
  if (e.type === 'section-done' && typeof e.body === 'string') {
    (turn.sections ??= []).push({
      index: Number(e.index),
      title: String(e.title),
      summary: String(e.summary),
      body: e.body,
      writing: false,
    });
  }
  if (
    e.type === 'stage' ||
    e.type === 'reading' ||
    e.type === 'galaxies' ||
    e.type === 'galaxy-error' ||
    e.type === 'galaxy-plan'
  ) {
    const note =
      (e.galaxyName ? String(e.galaxyName) + ' · ' : '') +
      (e.type === 'galaxies'
        ? 'Галактики · ' + turn.galaxies?.join(', ')
        : e.type === 'reading'
          ? 'Читаю ' + e.path
          : e.type === 'galaxy-plan'
            ? 'План готов'
            : String(e.note ?? e.error ?? ''));
    const lines = turn.process?.lines;
    // Стадии проверки уже сохраняются в отчёте RAG. В процессе показываем их
    // как текущий статус, без второй копии в общем чате.
    if (lines && e.verification !== true && lines.at(-1)?.note !== note) {
      const last = lines.at(-1);
      if (last) last.done = true;
      lines.push({ kind: 'stage', note, done: false });
    }
    return note;
  }
  return '';
}
