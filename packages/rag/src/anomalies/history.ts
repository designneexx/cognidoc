import type { AnomalyTurn } from '@cognidoc/contracts';
import type pg from 'pg';
import { z } from 'zod';
import { historyScope, historyStore } from '../history/store';

type Snapshot = { revision: number; turns: AnomalyTurn[] };
export interface AnomalyHistory {
  load(galaxyName?: string): Promise<Snapshot>;
  /** Конфликт версий возвращает undefined. Очистка сохраняет новую версию с turns: []. */
  save(
    galaxyName: string | undefined,
    revision: number,
    turns: AnomalyTurn[],
  ): Promise<Snapshot | undefined>;
}

const count = z.number().int().safe().nonnegative();
const strings = z.array(z.string());
const range = z.object({ fromLine: count.positive(), toLine: count.positive() });
const step = z.object({
  stage: z.enum(['route', 'inspect', 'reread', 'retry']),
  outcome: z.enum(['ok', 'budget', 'unavailable', 'truncated', 'invalid']),
  calls: count,
  elapsedMs: count,
  fragments: z.array(
    range.extend({
      id: z.string(),
      path: z.string(),
      node: z.string(),
      chars: count.positive(),
      partial: z.boolean(),
    }),
  ),
  reads: z.array(
    z.object({
      path: z.string(),
      status: z.enum([
        'read',
        'unavailable',
        'stale',
        'empty',
        'outside',
        'repeat',
        'limit',
        'rounds',
      ]),
      via: z.enum(['selection', 'request', 'graph']),
    }),
  ),
  checks: z.array(
    z.object({
      status: z.enum(['supported', 'refuted', 'unknown', 'hypothesis', 'rejected']),
      statement: z.string(),
      reason: z.string(),
      evidence: range.extend({ source: z.string(), quote: z.string() }).optional(),
    }),
  ),
});
const audit = z.object({
  maxFiles: count.positive(),
  maxRounds: count.positive(),
  steps: z.array(step),
});

/** Проверяем также ответ галактики перед сохранением общей истории. */
function validAudit({ paths, audit }: AnomalyTurn['results'][number]) {
  if (!audit) return true;
  return audit.steps.every(({ fragments, checks }) => {
    const sources = new Map(fragments.map((f) => [f.id, f]));
    if (sources.size !== fragments.length) return false;
    if (fragments.some((f) => !paths.includes(f.path) || f.fromLine > f.toLine)) return false;
    return checks.every(({ status, evidence }) => {
      if (status === 'rejected') return !evidence;
      if (!evidence?.quote.trim()) return false;
      const f = sources.get(evidence.source);
      return (
        f &&
        evidence.fromLine >= f.fromLine &&
        evidence.toLine === evidence.fromLine + evidence.quote.split('\n').length - 1 &&
        evidence.toLine <= f.toLine
      );
    });
  });
}

const turn: z.ZodType<AnomalyTurn> = z.object({
  question: z.string(),
  createdAt: z.string(),
  elapsedMs: count,
  tokenCeiling: count,
  calls: count,
  results: z.array(
    z
      .object({
        galaxyName: z.string().optional(),
        projectId: z.string(),
        generatedAt: z.string(),
        summary: z.string(),
        partial: z.boolean(),
        paths: strings,
        audit: audit.optional(),
        signals: z.array(
          z.object({
            id: z.string(),
            kind: z.enum(['arithmetic', 'http-method', 'manual']),
            limited: z.boolean().optional(),
            title: z.string(),
            observation: z.string(),
            expectation: z.string(),
            basis: z.enum(['naming', 'contract', 'usage']),
            alternatives: strings,
            missing: strings,
            evidence: z.array(
              z.object({
                id: z.string(),
                projectId: z.string(),
                nodeId: z.string(),
                relPath: z.string(),
                fromLine: count.positive(),
                toLine: count.positive(),
                excerpt: z.string(),
                role: z.enum(['observation', 'expectation', 'counterexample', 'context']),
                fingerprint: z.string(),
              }),
            ),
          }),
        ),
      })
      .refine(validAudit),
  ),
});

const MAX_TURNS = 20;
export const anomalySnapshot = z.object({ revision: count, turns: z.array(turn).max(MAX_TURNS) });

export function retainedTurns(turns: AnomalyTurn[]) {
  return turns.slice(-MAX_TURNS);
}

export function anomalyHistory(pool: pg.Pool, scope: string): AnomalyHistory {
  const id = 'anomaly-chat';
  const store = (galaxyName?: string) =>
    historyStore(
      pool,
      // Галактика с буквальным именем all не должна совпасть с общей областью.
      galaxyName === undefined
        ? historyScope(scope, id, 'all')
        : historyScope(scope, id, 'galaxy', galaxyName),
    );
  return {
    async load(galaxyName) {
      const { items } = await store(galaxyName).changes(0);
      const record = items.find((item) => item.id === id);
      if (!record) return { revision: 0, turns: [] };
      return anomalySnapshot.parse({ revision: record.revision, turns: record.chat?.turns });
    },
    async save(galaxyName, revision, turns) {
      const snapshot = anomalySnapshot.parse({ revision, turns: retainedTurns(turns) });
      // historyStore не разрешает «оживить» tombstone. Пустая ветка остаётся
      // редактируемой, а запоздалый ответ до очистки получит конфликт.
      const result = await store(galaxyName).save(id, revision, {
        mode: id,
        turns: snapshot.turns,
      });
      return result.ok ? { revision: result.record.revision, turns: snapshot.turns } : undefined;
    },
  };
}
