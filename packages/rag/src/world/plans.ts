import { assertSameTarget, planTargetSchema } from '@cognidoc/apply';
import type { RagSettings, WorldMember } from '@cognidoc/contracts';
import { z } from 'zod';
import type { RagConfig } from '../config';
import type { PlanRequest } from '../schemas/routing';
import { reason, type WorldClient } from './client';
import { memberGraphs } from './graph';
import type { WorldScope } from './search';
import { selectGalaxies } from './selection';
import { plan } from './stream';

const names = z.string().trim().min(1);
const pins = z.object({
  targetGalaxy: names.optional(),
  targetProject: names.optional(),
  target: planTargetSchema.optional(),
  targets: z.array(planTargetSchema).max(64).default([]),
});

export function planPins(
  raw: unknown,
  scope: WorldScope,
  members: WorldMember[],
  request: PlanRequest,
) {
  const values = pins.safeParse(raw);
  if (!values.success) return;
  const { targetGalaxy, targetProject, target, targets } = values.data;
  if (targetGalaxy && targetProject && targetProject !== targetGalaxy) return;
  const single = targetGalaxy ?? targetProject ?? (scope !== 'all' ? scope.galaxyName : undefined);
  if ((request.mode === 'outline' || target) && !single) return;
  if (single && !members.some((member) => member.galaxyName === single)) return;
  if (new Set(targets.map((item) => item.galaxyName)).size !== targets.length) return;
  return { single, target, targets };
}

type Options = {
  client: WorldClient;
  universe: string;
  members: WorldMember[];
  config: RagConfig;
  settings: RagSettings;
  request: PlanRequest;
  pins: NonNullable<ReturnType<typeof planPins>>;
  search: Awaited<ReturnType<WorldClient['search']>>;
  signal: AbortSignal;
  send: (event: object) => void;
};

/** Маршрутизатор выбирает имена. Корень, индекс, адрес сервиса и ссылку на
 * инструкции определяет только сервер. Не смешиваем пути и операции соседей. */
export async function planGalaxies(options: Options) {
  const { members, client, universe, config, settings, request, pins, search, signal, send } =
    options;
  const { result, rows } = search;
  const byName = new Map(members.map((member) => [member.galaxyName, member]));
  const known = new Map(pins.targets.map((item) => [item.galaxyName, item]));
  for (const item of known.values()) {
    if (item.universe !== universe || !byName.has(item.galaxyName))
      throw new Error('В предыдущем плане указана другая галактика или вселенная.');
  }
  async function route() {
    const single = pins.single ?? (members.length === 1 ? members[0]!.galaxyName : undefined);
    if (single) return [{ galaxyName: single, brief: '', localTask: '' }];
    send({
      type: 'stage',
      stage: 'select',
      note: 'Определяю, в каких галактиках нужны изменения.',
    });
    const responses = await memberGraphs(
      client,
      members.filter((m) => rows.some((r) => r.target.galaxyName === m.galaxyName)),
      signal,
    );
    signal.throwIfAborted();
    const graph = responses.flatMap((item) => {
      if (item.status === 'rejected') return [];
      const row = rows.find((r) => r.target.galaxyName === item.value.target.galaxyName);
      if (!row || row.generation !== item.value.generation) return [];
      assertSameTarget(row.target, item.value.target);
      return [item.value];
    });
    return selectGalaxies({
      config,
      settings,
      request,
      previous: pins.targets,
      members,
      graph,
      result,
      signal,
      send,
    });
  }

  const choices = await route();
  signal.throwIfAborted();
  if (!choices.length)
    throw new Error(
      'Не удалось определить галактики для правок. Уточните, какое поведение нужно изменить.',
    );
  send({ type: 'galaxies', galaxies: choices.map((item) => item.galaxyName) });
  const failures = [...result.failures];
  const outcomes = await Promise.all(
    choices.map(async ({ galaxyName, brief, localTask }) => {
      try {
        const member = byName.get(galaxyName);
        if (!member) throw new Error('Неизвестная галактика');
        const current = await client.info(member, signal);
        const previous = rows.find((row) => row.target.galaxyName === galaxyName);
        if (previous) {
          assertSameTarget(previous.target, current.target);
          if (previous.generation !== current.generation)
            throw new Error('Публикация изменилась во время поиска. Повторите запрос.');
        }
        const expected = known.get(galaxyName);
        if (expected) assertSameTarget(expected, current.target);
        if (pins.target) assertSameTarget(pins.target, current.target);
        signal.throwIfAborted();
        const completed = await plan(
          client,
          member,
          current.target,
          request,
          result,
          signal,
          send,
          brief,
          localTask,
        );
        send({ type: 'galaxy-plan', galaxyName, ...completed });
        return completed;
      } catch (error) {
        signal.throwIfAborted();
        const failure = { galaxyName, error: reason(error) };
        const prior = failures.findIndex((f) => f.galaxyName === galaxyName);
        if (prior >= 0) failures[prior] = failure;
        else failures.push(failure);
        send({ type: 'galaxy-error', ...failure });
        return;
      }
    }),
  );
  signal.throwIfAborted();
  const plans = outcomes.flatMap((item) => (item ? [item] : []));
  if (!plans.length)
    throw new Error(failures.map((f) => f.galaxyName + ' · ' + f.error).join('\n'));
  send({
    type: 'done',
    ...(plans.length === 1 ? plans[0] : {}),
    plans,
    partial: failures.length > 0,
    failures,
  });
}
