import { randomUUID } from 'node:crypto';
import { type PlanTarget, assertPlanTarget } from '@cognidoc/apply';
import { inspectSelectedFiles } from '@cognidoc/core';
import type { Express } from 'express';
import { z } from 'zod';
import type { RawDocumentation } from '../corpus/types';
import type { RetrievedFragment } from '../index-store/retriever';
import { renderSourceExcerpt } from '../research/excerpts';
import { readResearchFile, SnapshotChangedError } from '../research/files';
import { sourceCheck } from '../research/freshness';
import { query, snapshot } from './search';

export const MAX_WORLD_READS = 3;
export const REVIEW_CHARS = 6000;
const reviewRequest = z.object({
  fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
  fromLine: z.number().int().positive().safe().optional(),
  toLine: z.number().int().positive().safe().optional(),
});
export type SourceReview = z.infer<typeof reviewRequest>;

const ticketRequest = snapshot.extend({
  ticket: z.string().uuid(),
  paths: z.array(z.string().min(1)).max(35),
  query,
  compare: z.record(z.string().nullable()).optional(),
  review: reviewRequest.optional(),
});

export const sourceResponse = snapshot.extend({
  canReview: z.literal(true).optional(),
  files: z
    .array(
      z.object({
        path: z.string(),
        fingerprint: z.string().nullable(),
        status: z.enum(['current', 'unknown', 'stale', 'unavailable', 'new']),
        createdAt: z.string().optional(),
        modifiedAt: z.string().optional(),
        publishedAt: z.string().optional(),
        readAt: z.string().optional(),
        changedDuring: z.boolean().optional(),
        reread: z.boolean().optional(),
        excerpt: z.string().max(16000).optional(),
      }),
    )
    .max(35),
});

type Ticket = {
  allowed: Set<string>;
  started: number;
  generation: string;
  checked: Map<string, string>;
  reads: number;
};

/** Номера принадлежат исходнику, даже когда выбирается только середина файла. */
function excerptForReview(text: string, review: SourceReview, query: string): string {
  const lines = text.split(/\r?\n/);
  const { fromLine = 1 } = review;
  // Как в inspectLines, окно в конце файла содержит только существующие строки.
  const toLine = Math.min(review.toLine ?? lines.length, lines.length);
  if (fromLine > toLine) return '';
  return renderSourceExcerpt(
    lines.slice(fromLine - 1, toLine).join('\n'),
    REVIEW_CHARS,
    query.slice(0, 4000),
    fromLine,
  )
    .split('\n')
    .filter((line) => /^\d+: /.test(line))
    .join('\n');
}

/** Проверяет только пути из недавней поисковой выдачи в корне ответившей галактики.
 * Временный билет не содержит текстов и не попадает в события браузера. */
export function registerSourceChecks(
  app: Express,
  target: PlanTarget,
  root: string | undefined,
  generation: () => Promise<string | undefined>,
) {
  const tickets = new Map<string, Ticket>();
  // Не удерживаем в кеше весь граф ради сравнения отпечатков.
  let current: { generation: string; doc: RawDocumentation } | undefined;
  app.post('/api/world/sources', async (req, res) => {
    const input = ticketRequest.safeParse(req.body);
    if (!root || !input.success) return void res.sendStatus(400);
    const { ticket, paths, query, compare, review } = input.data;
    const entry = tickets.get(ticket);
    const published = current;
    if (
      !published ||
      !entry ||
      entry.generation !== input.data.generation ||
      entry.generation !== published.generation ||
      Date.now() - entry.started > 30 * 60_000 ||
      paths.some((path) => !entry.allowed.has(path))
    )
      return void res.sendStatus(409);
    const abort = new AbortController();
    res.once('close', () => abort.abort());
    const { signal } = abort;
    try {
      if (
        input.data.target.projectId !== target.projectId ||
        input.data.target.rootId !== target.rootId ||
        input.data.target.universe !== target.universe ||
        input.data.target.galaxyName !== target.galaxyName ||
        (await generation()) !== published.generation
      )
        return void res.sendStatus(409);
      await assertPlanTarget(root, target);
      // Дочитывание не открывает новые пути и не обновляет эталон сравнения.
      if (review) {
        if (
          compare ||
          paths.length !== 1 ||
          entry.reads >= MAX_WORLD_READS ||
          entry.checked.get(paths[0]!) !== review.fingerprint
        )
          return void res.sendStatus(409);
        entry.reads++;
      }
      const files: z.infer<typeof sourceResponse>['files'] = [];
      const selected = new Set(paths);
      for (const path of selected) {
        signal.throwIfAborted();
        try {
          const file = await readResearchFile(root, path, signal);
          if (review && file.fingerprint !== review.fingerprint) return void res.sendStatus(409);
          const info = sourceCheck(path, file, published.doc, entry.started);
          const changed = !!compare && compare[path] !== file.fingerprint;
          // Структурная карточка fast помогает найти узел, но не описывает его поведение.
          const needText =
            !!review ||
            changed ||
            (!compare && (info.status !== 'current' || published.doc.generation?.structuralOnly));
          if (needText) {
            // Те же ограничения выбранных путей, что в одиночной Вики.
            const identity = await inspectSelectedFiles({ rootDir: root, paths: [path], signal });
            if (identity.fingerprints[path] !== file.fingerprint)
              throw new SnapshotChangedError(path);
          }
          files.push({
            ...info,
            fingerprint: file.fingerprint,
            ...(needText && {
              excerpt: review
                ? excerptForReview(file.text, review, query)
                : renderSourceExcerpt(file.text, 12000, query.slice(0, 4000)),
            }),
          });
          // Устаревший README часто ведёт к появившимся после публикации инструкциям.
          // Один переход, только соседние Markdown-файлы из корневого README.
          if (!review && !compare && /^readme\.md$/i.test(path) && info.status === 'stale') {
            for (const link of file.text.matchAll(
              /\]\((?:\.\/)?([\p{L}\p{N}_-]+\.md)(?:#[^)]*)?\)/giu,
            )) {
              if (selected.size >= paths.length + 3) break;
              const name = link[1]!;
              if (!Object.hasOwn(published.doc.pages, name)) {
                selected.add(name);
                entry.allowed.add(name);
              }
            }
          }
        } catch (error) {
          signal.throwIfAborted();
          files.push({
            ...sourceCheck(path, undefined, published.doc),
            fingerprint: null,
            ...(error instanceof SnapshotChangedError && { changedDuring: true }),
          });
        }
      }
      if ((await generation()) !== published.generation) return void res.sendStatus(409);
      if (!review && !compare)
        for (const file of files) {
          if (file.fingerprint) entry.checked.set(file.path, file.fingerprint);
          else entry.checked.delete(file.path);
        }
      res.json({ target, generation: published.generation, files, canReview: true });
    } catch {
      if (!signal.aborted) res.sendStatus(503);
    }
  });
  return {
    publication(doc: RawDocumentation, generation: string) {
      current = {
        generation,
        doc: {
          project: doc.project,
          generatedAt: doc.generatedAt,
          generation: doc.generation,
          pages: Object.fromEntries(
            Object.keys(doc.pages).map((path) => [path, { relPath: path }]),
          ),
        },
      };
    },
    register(generation: string, fragments: RetrievedFragment[], started = Date.now()) {
      if (!root || current?.generation !== generation) return;
      const sourceTicket = randomUUID();
      const allowed = new Set(
        fragments.filter((item) => item.kind === 'page').map((item) => item.relPath || item.path),
      );
      while (tickets.size >= 256) tickets.delete(tickets.keys().next().value!);
      tickets.set(sourceTicket, { allowed, started, generation, checked: new Map(), reads: 0 });
      return { sourceTicket, publishedAt: current.doc.generatedAt };
    },
  };
}
