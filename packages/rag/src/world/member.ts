import {
  assertPlanTarget,
  assertSameTarget,
  planTargetSchema,
  type PlanTarget,
} from '@cognidoc/apply';
import type { Express } from 'express';
import { z } from 'zod';
import { parseDocumentation } from '../corpus/load';
import type { Wiki } from '../wiki';
import { registerMemberGraph } from './graph';
import { query } from './search';
import { registerSourceChecks } from './sourceChecks';

export function buildUrl(origin: string, id: string, target?: PlanTarget): string {
  const path = origin + '/build/' + id;
  if (!target) return path;
  const { galaxyName, projectId, rootId } = target;
  return path + '?' + new URLSearchParams({ galaxyName, projectId, rootId }).toString();
}

export function checkTarget(target: PlanTarget | undefined, received: unknown): void {
  if (received !== undefined) {
    const parsed = planTargetSchema.safeParse(received);
    if (!parsed.success) throw new Error('Некорректная цель плана');
    assertSameTarget(target, parsed.data);
  }
}

export function memberRoutes(
  app: Express,
  wiki: Wiki,
  target: PlanTarget,
  tags: string[],
  root?: string,
): void {
  const index = wiki.index();
  // После самостоятельной публикации нужно подтвердить корень нового поколения.
  let checkedGeneration: string | undefined;
  const checks = registerSourceChecks(app, target, root, () => index.generation());
  async function publication() {
    const stored = await index.documentation();
    if (!stored) throw new Error('Документация ещё не опубликована');
    const doc = parseDocumentation(stored.content);
    if (doc.rootDir) await assertPlanTarget(doc.rootDir, target);
    checks.publication(doc, stored.generation);
    checkedGeneration = stored.generation;
    return { doc, generation: stored.generation };
  }
  registerMemberGraph(app, target, tags, () => index.generation(), publication);
  app.get('/api/world/member', async (_req, res) => {
    try {
      const { doc, generation } = await publication();
      res.json({
        target,
        tags,
        generation,
        galaxy: doc.project,
        purpose: doc.purpose?.slice(0, 2000),
        overview: doc.overview?.slice(0, 5000),
        summary: { files: Object.keys(doc.pages).length, groups: doc.categories?.length ?? 0 },
      });
    } catch (error) {
      res
        .status(503)
        .json({ error: error instanceof Error ? error.message : 'Документация недоступна' });
    }
  });
  app.post('/api/world/search', async (req, res) => {
    const parsed = z
      .object({
        query,
        chat: z.boolean().optional(),
        universe: z.literal(target.universe),
        galaxyName: z.literal(target.galaxyName),
        projectName: z.literal(target.galaxyName).optional(),
      })
      .safeParse({ ...req.body, galaxyName: req.body?.galaxyName ?? req.body?.projectName });
    if (!parsed.success)
      return void res.status(400).json({ error: 'Проверьте имя участника, вселенную и запрос' });
    const started = Date.now();
    try {
      const result = await index.searcher.search(parsed.data.query, 8);
      if (res.destroyed) return;
      if (
        result.generation !== checkedGeneration &&
        (await publication()).generation !== result.generation
      ) {
        index.searcher.invalidate();
        throw new Error('Публикация изменилась во время поиска');
      }
      const fragments = result.fragments.slice(0, 32).map((item) => {
        if (item.projectId && item.projectId !== target.projectId)
          throw new Error('В выдаче другая галактика');
        return { ...item, projectId: target.projectId, text: item.text.slice(0, 4000) };
      });
      const ticket = parsed.data.chat
        ? checks.register(result.generation, fragments, started)
        : undefined;
      res.json({ target, generation: result.generation, fragments, ...ticket });
    } catch {
      res.status(503).json({ error: 'Индекс участника недоступен' });
    }
  });
}
