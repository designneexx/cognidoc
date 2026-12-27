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

const ticketRequest = snapshot.extend({
  ticket: z.string().uuid(),
  paths: z.array(z.string().min(1)).max(35),
  query,
  compare: z.record(z.string().nullable()).optional(),
});

export const sourceResponse = snapshot.extend({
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

type Ticket = { allowed: Set<string>; started: number; generation: string };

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
    const { ticket, paths, query, compare } = input.data;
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
      const files: z.infer<typeof sourceResponse>['files'] = [];
      const selected = new Set(paths);
      for (const path of selected) {
        signal.throwIfAborted();
        try {
          const file = await readResearchFile(root, path, signal);
          const info = sourceCheck(path, file, published.doc, entry.started);
          const changed = !!compare && compare[path] !== file.fingerprint;
          // Структурная карточка fast помогает найти узел, но не описывает его поведение.
          const needText =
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
              excerpt: renderSourceExcerpt(file.text, 12000, query.slice(0, 4000)),
            }),
          });
          // Устаревший README часто ведёт к появившимся после публикации инструкциям.
          // Один переход, только соседние Markdown-файлы из корневого README.
          if (!compare && /^readme\.md$/i.test(path) && info.status === 'stale') {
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
      res.json({ target, generation: published.generation, files });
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
      tickets.set(sourceTicket, { allowed, started, generation });
      return { sourceTicket, publishedAt: current.doc.generatedAt };
    },
  };
}
