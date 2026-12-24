import type { WorldTarget } from '../world/api';
import type { PlanEvent, PlanResult } from './api';
import { pushLine, withStage } from './process';
import type { ChatTurn, PlanDraft, Process } from './turn';

export function knownTargets(messages: ChatTurn[]): WorldTarget[] {
  const targets = new Map<string, WorldTarget>();
  for (const turn of messages) {
    for (const result of turn.plans ?? (turn.plan ? [turn.plan] : [])) {
      if (result.target) targets.set(result.target.galaxyName, result.target);
    }
  }
  return [...targets.values()];
}

type Entry = Extract<PlanEvent, { type: 'galaxy-plan' | 'done'; id: string }>;
function result({
  plan,
  id,
  url,
  target,
}: Pick<Entry, 'plan' | 'id' | 'url' | 'target'>): PlanResult {
  return { ...plan, id, url, ...(target ? { target } : {}) };
}

function summary(plans: PlanResult[]) {
  return plans
    .map((plan) =>
      [plan.target?.galaxyName, plan.summary || plan.report].filter(Boolean).join(' · '),
    )
    .join('\n\n');
}

/** Галактики могут одновременно присылать шаги с одинаковыми относительными путями. */
export function applyPlanEvent(turn: ChatTurn, event: PlanEvent): ChatTurn {
  let process: Process = turn.process ?? { lines: [], working: true, error: false };
  const finish = (error = false): Process => ({
    ...process,
    working: false,
    error,
    lines: process.lines.map((line) => (line.kind === 'stage' ? { ...line, done: true } : line)),
  });
  switch (event.type) {
    case 'world':
      return { ...turn, worldResult: event };
    case 'galaxies':
      return { ...turn, galaxies: event.galaxies };
    case 'galaxy-plan': {
      const plans = [
        ...(turn.plans ?? []).filter((plan) => plan.target?.galaxyName !== event.galaxyName),
        result(event),
      ];
      return {
        ...turn,
        plans,
        content: summary(plans),
        planDrafts: turn.planDrafts?.filter((d) => d.galaxyName !== event.galaxyName),
      };
    }
    case 'galaxy-error':
      return {
        ...turn,
        planCoverage: {
          partial: true,
          failures: [
            ...(turn.planCoverage?.failures ?? []),
            { galaxyName: event.galaxyName, error: event.error },
          ],
        },
        planDrafts: turn.planDrafts?.map((d) =>
          d.galaxyName === event.galaxyName ? { ...d, writing: false } : d,
        ),
      };
    case 'done': {
      const done = {
        ...turn,
        streaming: false,
        process: finish(),
        planDraft: undefined,
        planDrafts: undefined,
      };
      if ('plans' in event) {
        const plans = event.plans.map(result);
        return {
          ...done,
          plans,
          content: summary(plans) || 'Планировщик не предложил изменений.',
          planCoverage: { partial: event.partial, failures: event.failures },
        };
      }
      return { ...done, content: event.plan.summary, plan: result(event) };
    }
    case 'error':
      return {
        ...turn,
        error: event.message,
        streaming: false,
        process: finish(true),
        planDraft: turn.planDraft ? { ...turn.planDraft, writing: false } : undefined,
        planDrafts: turn.planDrafts?.map((d) => ({ ...d, writing: false })),
      };
  }
  const name = event.galaxyName;
  const label = (path: string) => (name ? name + ' / ' + path : path);
  const previous = name
    ? turn.planDrafts?.find((item) => item.galaxyName === name)
    : turn.planDraft;
  let draft: PlanDraft = previous ?? {
    summary: '',
    steps: [],
    read: [],
    edit: [],
    missing: [],
    files: [],
    writing: true,
  };
  switch (event.type) {
    case 'stage':
      return { ...turn, process: withStage(process, label(event.note)) };
    case 'selection':
      draft = { ...draft, edit: event.edit, read: event.read, missing: event.missing };
      break;
    case 'reading': {
      const status = event.status ?? (event.truncated ? 'partial' : 'read');
      const content = event.content ?? (event.truncated ? 'partial' : 'full');
      const report = {
        path: event.path,
        status,
        content,
        editable: event.editable ?? false,
      } as const;
      const path = label(event.path);
      process = pushLine(process, {
        kind: 'reading',
        paths: [path],
        chars: event.chars,
        unavailable: status === 'missing' ? [path] : [],
        files: [{ ...report, path }],
      });
      draft = {
        ...draft,
        files: [...draft.files.filter((item) => item.path !== event.path), report],
      };
      break;
    }
    case 'summary':
      draft = { ...draft, summary: event.text };
      break;
    case 'step':
      draft = { ...draft, steps: [...draft.steps, event.step] };
      break;
  }
  if (!name) return { ...turn, process, planDraft: draft };
  const current = { ...draft, galaxyName: name };
  const planDrafts = previous
    ? turn.planDrafts!.map((item) => (item === previous ? current : item))
    : [...(turn.planDrafts ?? []), current];
  return { ...turn, process, planDrafts };
}
