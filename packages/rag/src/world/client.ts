import { planTargetSchema, type PlanTarget } from '@cognidoc/apply';
import { combineAbortSignals, type WorldMember } from '@cognidoc/contracts';
import pLimit from 'p-limit';
import { z, ZodError } from 'zod';
import { abortable } from '../chat/control';
import { overview, rank, searchResults, type WorldFailure, type WorldResult } from './search';

export function reason(error: unknown): string {
  if (error instanceof ZodError || error instanceof SyntaxError)
    return 'Некорректный ответ участника';
  if (error instanceof TypeError) return 'Нет соединения с участником';
  return error instanceof Error ? error.message : 'Участник недоступен';
}

/** Ограничение запросов к участникам и отдельные очереди редактора и остановки. */
export function worldClient(universe: string, concurrency: number, timeout: number) {
  const limit = pLimit(concurrency);
  // При concurrency=1 занятый SSE-поток не должен блокировать свою остановку.
  const control = pLimit(1);
  // Список планов в редакторе должен обновляться и при занятых потоках Planner.
  const workspace = pLimit(Math.min(4, concurrency));

  function request<T>(
    member: WorldMember,
    path: string,
    signal: AbortSignal,
    read: (response: Response, signal: AbortSignal, onData: () => void) => Promise<T>,
    options: {
      body?: object;
      head?: boolean;
      control?: boolean;
      workspace?: boolean;
      node?: { target: PlanTarget; generation?: string };
    } = {},
  ) {
    const { body, head, node } = options;
    const queue = options.control ? control : options.workspace ? workspace : limit;
    const job = queue(async () => {
      signal.throwIfAborted();
      const stream = node && (path === '/api/node-research' || path === '/api/node-research/deep');
      // Для узлов ограничиваем паузу между сообщениями, а не общую длительность разбора.
      // Участник посылает heartbeat каждые 15 с, включая ожидание модели.
      const budget = stream
        ? Math.max(timeout, 60000)
        : path === '/api/plan' ||
            path === '/api/node-research/deep/plan' ||
            path === '/api/anomalies/discover' ||
            path === '/api/anomalies/investigate'
          ? Math.max(timeout, 600000)
          : Math.min(timeout, path === '/api/health' ? 1500 : 15000);
      const deadline = new AbortController();
      const timer = setTimeout(() => deadline.abort(), budget);
      const combined = combineAbortSignals(signal, deadline.signal);
      const binding = node && encodeURIComponent(JSON.stringify(node));
      let res: Response | undefined;
      try {
        res = await fetch(member.url + path, {
          redirect: 'error',
          ...(!body && binding ? { headers: { 'X-Cognidoc-Node': binding } } : {}),
          ...(head ? { method: 'HEAD' } : {}),
          signal: combined.signal,
          ...(body
            ? {
                method: 'POST',
                body: JSON.stringify(body),
                headers: {
                  'Content-Type': 'application/json',
                  ...(binding ? { 'X-Cognidoc-Node': binding } : {}),
                },
              }
            : {}),
        });
        if (!res.ok && !(node && (res.status === 400 || res.status === 409)))
          throw new Error('Участник ' + member.galaxyName + ' вернул HTTP ' + res.status);
        if (res.ok && binding && res.headers.get('x-cognidoc-node') !== binding)
          throw new Error('Участник не подтвердил галактику исследования.');
        return await read(res, combined.signal, () => timer.refresh());
      } catch (error) {
        if (deadline.signal.aborted)
          throw new Error('Истекло время ожидания участника ' + member.galaxyName);
        throw error;
      } finally {
        clearTimeout(timer);
        if (res?.body && !res.body.locked) await res.body.cancel().catch(() => {});
        combined.dispose();
      }
    });
    return abortable(job, signal);
  }

  function verify(member: WorldMember, target: PlanTarget) {
    if (target.universe !== universe || target.galaxyName !== member.galaxyName)
      throw new Error('Сервис сообщил другую вселенную или имя галактики');
    return target;
  }

  function health(member: WorldMember, signal: AbortSignal, control = false) {
    return request(
      member,
      '/api/health',
      signal,
      async (response) => {
        const { target } = z.object({ target: planTargetSchema }).parse(await response.json());
        return verify(member, target);
      },
      { control, workspace: true },
    );
  }

  function info(member: WorldMember, signal: AbortSignal) {
    return request(member, '/api/world/member', signal, async (response) => {
      const data = overview.parse(await response.json());
      verify(member, data.target);
      return data;
    });
  }

  async function search(
    members: WorldMember[],
    query: string,
    signal: AbortSignal,
    chat = false,
    priority = new Set<string>(),
  ) {
    const outcomes = await Promise.allSettled(
      members.map((member) =>
        request(
          member,
          '/api/world/search',
          signal,
          async (response) => {
            const data = searchResults.parse(await response.json());
            verify(member, data.target);
            if (data.fragments.some((f) => f.projectId !== data.target.projectId))
              throw new Error('Галактика фрагмента не совпадает с индексом участника');
            return data;
          },
          {
            body: {
              universe,
              galaxyName: member.galaxyName,
              query: [
                query,
                ...[...priority]
                  .filter((path) => path.startsWith(member.galaxyName + ':'))
                  .map((path) => path.slice(member.galaxyName.length + 1))
                  .filter((path) => !query.includes(path)),
              ].join('\n'),
              ...(chat && { chat }),
            },
          },
        ),
      ),
    );
    signal.throwIfAborted();
    const failures: WorldFailure[] = [];
    const rows = outcomes.flatMap((outcome, i) => {
      if (outcome.status === 'fulfilled') return [outcome.value];
      failures.push({ galaxyName: members[i]!.galaxyName, error: reason(outcome.reason) });
      return [];
    });
    const result: WorldResult = {
      hits: rank(query, rows, priority),
      partial: !!failures.length,
      failures,
    };
    return { result, rows };
  }

  function document(member: WorldMember, signal: AbortSignal, head: boolean) {
    return request(
      member,
      '/api/documentation?published=1',
      signal,
      async (res) => {
        const raw = res.headers.get('x-cognidoc-target');
        if (!raw) throw new Error('Сервис не подтвердил галактику документации');
        const target = verify(member, planTargetSchema.parse(JSON.parse(decodeURIComponent(raw))));
        return { target, headers: res.headers, content: head ? undefined : await res.text() };
      },
      { head, workspace: head },
    );
  }
  return { request, health, info, search, document, verify };
}
export type WorldClient = ReturnType<typeof worldClient>;
