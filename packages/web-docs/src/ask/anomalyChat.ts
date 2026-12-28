import type { AnomalySearchResult, AnomalyTurn } from '@cognidoc/contracts';
import type { World } from '../world/api';
import { readEvents } from './sse';

const url = '/api/anomalies/chat';
export type AnomalyScope = { world?: World; galaxyName?: string };
export type AnomalyThread = { revision: number; turns: AnomalyTurn[] };
export class AnomalyConflict extends Error {}

function validAudit({ audit, paths }: AnomalySearchResult) {
  if (audit === undefined) return true;
  const count = (n: number) => Number.isSafeInteger(n) && n >= 0;
  return (
    count(audit?.maxFiles) &&
    count(audit.maxRounds) &&
    Array.isArray(audit.steps) &&
    audit.steps.every(
      (s) =>
        count(s?.calls) &&
        count(s.elapsedMs) &&
        ['route', 'inspect', 'reread', 'retry'].includes(s.stage) &&
        ['ok', 'budget', 'unavailable', 'truncated', 'invalid'].includes(s.outcome) &&
        Array.isArray(s.reads) &&
        s.reads.every(
          (r) =>
            typeof r?.path === 'string' &&
            ['selection', 'request', 'graph'].includes(r.via) &&
            [
              'read',
              'unavailable',
              'stale',
              'empty',
              'outside',
              'repeat',
              'limit',
              'rounds',
            ].includes(r.status),
        ) &&
        Array.isArray(s.fragments) &&
        s.fragments.every(
          (f) =>
            typeof f?.id === 'string' &&
            typeof f.node === 'string' &&
            typeof f.path === 'string' &&
            paths.includes(f.path) &&
            !/(^[/\\]|:|\\|(^|\/)\.\.(\/|$))/.test(f.path) &&
            count(f.chars) &&
            count(f.fromLine) &&
            count(f.toLine) &&
            f.fromLine > 0 &&
            f.toLine >= f.fromLine,
        ) &&
        Array.isArray(s.checks) &&
        s.checks.every((c) => {
          if (typeof c?.statement !== 'string' || typeof c.reason !== 'string') return false;
          if (c.status === 'rejected') return !c.evidence;
          const e = c.evidence;
          const f = s.fragments.find((item) => item.id === e?.source);
          return (
            ['supported', 'refuted', 'unknown', 'hypothesis'].includes(c.status) &&
            e &&
            f &&
            typeof e.quote === 'string' &&
            !!e.quote.trim() &&
            count(e.fromLine) &&
            count(e.toLine) &&
            e.fromLine >= f.fromLine &&
            e.fromLine <= e.toLine &&
            e.toLine <= f.toLine
          );
        }),
    )
  );
}

function thread(value: unknown, { world, galaxyName }: AnomalyScope): AnomalyThread {
  const data = value as AnomalyThread;
  if (
    !Number.isSafeInteger(data?.revision) ||
    data.revision < 0 ||
    !Array.isArray(data.turns) ||
    !data.turns.every(
      (turn) =>
        typeof turn?.question === 'string' &&
        typeof turn.createdAt === 'string' &&
        Array.isArray(turn.results) &&
        turn.results.every(
          (result) =>
            (world && !galaxyName
              ? world.galaxies.some((g) => g.galaxyName === result?.galaxyName)
              : result?.galaxyName === galaxyName) &&
            typeof result?.summary === 'string' &&
            Array.isArray(result.paths) &&
            validAudit(result) &&
            Array.isArray(result.signals) &&
            result.signals.every(
              (item) =>
                item?.kind === 'manual' &&
                item.id?.startsWith('node:') &&
                typeof item.observation === 'string' &&
                Array.isArray(item.evidence) &&
                Array.isArray(item.missing) &&
                Array.isArray(item.alternatives),
            ),
        ),
    )
  )
    throw new Error('Чат не соответствует выбранной области поиска или повреждён.');
  return { revision: data.revision, turns: data.turns };
}

async function request(path: string, options: RequestInit) {
  const response = await fetch(path, options);
  if (response.ok) return response;
  const body = await response.json().catch(() => null);
  if (response.status === 409) throw new AnomalyConflict();
  throw new Error(typeof body?.error === 'string' ? body.error : 'Чат аномалий недоступен.');
}

export async function anomalyHistory(
  scope: AnomalyScope,
  signal: AbortSignal,
  clearRevision?: number,
) {
  const params = new URLSearchParams();
  if (scope.galaxyName) params.set('galaxyName', scope.galaxyName);
  if (clearRevision !== undefined) params.set('revision', String(clearRevision));
  const response = await request(url + (params.size ? '?' + params : ''), {
    method: clearRevision === undefined ? 'GET' : 'DELETE',
    signal,
  });
  return thread(await response.json(), scope);
}

export async function searchAnomalies(
  scope: AnomalyScope,
  revision: number,
  question: string,
  signal: AbortSignal,
  stage: (note: string) => void,
) {
  const response = await request(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
    body: JSON.stringify({ question: question.trim(), revision, galaxyName: scope.galaxyName }),
    signal,
  });
  if (!response.body) throw new Error('Сервис не вернул данные поиска.');
  for await (const event of readEvents(response.body)) {
    signal.throwIfAborted();
    if (event.type === 'stage' && typeof event.note === 'string') stage(event.note);
    if (event.type === 'error') {
      if (event.code === 'conflict') throw new AnomalyConflict();
      throw new Error(typeof event.message === 'string' ? event.message : 'Поиск прерван.');
    }
    if (event.type === 'done') {
      const result = thread(event, scope);
      if (result.revision <= revision || result.turns.at(-1)?.question !== question.trim())
        throw new Error('Ответ относится к другому запросу. Обновите чат.');
      return result;
    }
  }
  throw new Error('Связь прервалась до завершения поиска. Обновите чат.');
}
