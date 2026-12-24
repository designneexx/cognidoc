import { assertSameTarget, planTargetSchema, type PlanTarget } from '@cognidoc/apply';
import type { WorldMember } from '@cognidoc/contracts';
import type { Express, Response } from 'express';
import { z } from 'zod';
import { abortable } from '../chat/control';
import { reason, type WorldClient } from './client';
import { buildUrl } from './member';

const listing = z.object({
  target: planTargetSchema,
  plans: z.array(
    z.object({
      id: z.string().uuid(),
      summary: z.string(),
      operations: z.number().int().nonnegative(),
      target: planTargetSchema,
    }),
  ),
});

type Entry = { member: WorldMember; target: PlanTarget };

/** VS Code привязывает запрос к каноническому каталогу. Короткий кэш только для
 * обнаружения участника, его ответ проверяется заново при каждом обращении. */
export function registerWorkspaceRoutes(app: Express, members: WorldMember[], client: WorldClient) {
  let cached: { expires: number; entries: Promise<Entry[]> } | undefined;
  async function discover() {
    // Один обход на все окна VS Code. Смена открытой папки отменяет ожидание
    // конкретного клиента, остальные окна всё ещё могут ждать тот же ответ.
    const deadline = AbortSignal.timeout(4000);
    const results = await Promise.allSettled(
      members.map(async (member) => ({
        member,
        target: await client.health(member, deadline),
      })),
    );
    return results.flatMap((result) => (result.status === 'fulfilled' ? [result.value] : []));
  }
  async function lookup(rootId: unknown, res: Response, signal: AbortSignal) {
    if (typeof rootId !== 'string' || !/^[0-9a-f]{64}$/u.test(rootId)) {
      res.status(400).json({ error: 'Нужен корректный rootId рабочей папки.' });
      return;
    }
    if (!cached || Date.now() >= cached.expires)
      cached = { entries: discover(), expires: Date.now() + 5000 };
    const entries = await abortable(cached.entries, signal);
    const matches = entries.filter((item) => item.target.rootId === rootId);
    if (matches.length > 1) {
      res.status(409).json({ error: 'Эта папка соответствует нескольким галактикам.' });
      return;
    }
    if (!matches.length) {
      if (entries.length < members.length)
        res.status(503).json({ error: 'Не все галактики доступны для сверки рабочей папки.' });
      else res.status(404).json({ error: 'Галактика для этой рабочей папки не найдена.' });
      return;
    }
    return matches[0];
  }

  app.post('/api/reload', async (req, res) => {
    const control = new AbortController();
    res.once('close', () => control.abort());
    try {
      const entry = await lookup(req.query.rootId, res, control.signal);
      if (!entry) return;
      const data = await client.request(
        entry.member,
        '/api/reload?rootId=' + entry.target.rootId,
        control.signal,
        async (response) =>
          z.object({ pages: z.number().int().nonnegative() }).parse(await response.json()),
        { body: {}, workspace: true },
      );
      if (!res.destroyed) res.json(data);
    } catch (error) {
      if (!res.destroyed) res.status(503).json({ error: reason(error) });
    }
  });

  app.get('/api/builds', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const control = new AbortController();
    res.once('close', () => control.abort());
    try {
      const entry = await lookup(req.query.rootId, res, control.signal);
      if (!entry) return;
      const { member, target } = entry;
      const data = await client.request(
        member,
        '/api/builds?rootId=' + target.rootId,
        control.signal,
        async (response) => listing.parse(await response.json()),
        { workspace: true },
      );
      assertSameTarget(target, data.target);
      const plans = data.plans
        .filter((item) => item.operations > 0)
        .map((item) => {
          assertSameTarget(target, item.target);
          return { ...item, url: buildUrl(member.url, item.id, target) };
        });
      if (!res.destroyed) res.json({ world: true, rootId: target.rootId, target, plans });
    } catch (error) {
      if (!res.destroyed) res.status(503).json({ error: reason(error) });
    }
  });

  app.get('/api/documentation', async (req, res) => {
    const control = new AbortController();
    res.once('close', () => control.abort());
    const { rootId, galaxyName, projectName } = req.query;
    const name = galaxyName ?? projectName;
    if (galaxyName !== undefined && projectName !== undefined && galaxyName !== projectName)
      return void res.status(400).json({ error: 'Указаны разные галактики.' });
    try {
      const entry = rootId !== undefined ? await lookup(rootId, res, control.signal) : undefined;
      if (rootId !== undefined && !entry) return;
      if (entry && name !== undefined && entry.member.galaxyName !== name)
        return void res.status(409).json({ error: 'Галактика не соответствует рабочей папке.' });
      const member = entry?.member ?? members.find((candidate) => candidate.galaxyName === name);
      if (!member) return void res.status(404).json({ error: 'Неизвестная галактика вселенной' });
      const { headers, content, target } = await client.document(
        member,
        control.signal,
        req.method === 'HEAD',
      );
      if (entry) assertSameTarget(entry.target, target);
      for (const key of [
        'etag',
        'x-cognidoc-target',
        'x-cognidoc-plan-context',
        'x-source-root',
        'x-cognidoc-planner',
      ]) {
        const value = headers.get(key);
        if (value) res.setHeader(key, value);
      }
      res.setHeader('X-Cognidoc-World', '1');
      res.setHeader('X-Cognidoc-Chats', '1');
      if (req.headers['if-none-match'] === headers.get('etag')) return void res.status(304).end();
      res.type('application/json').send(content);
    } catch (error) {
      if (!res.destroyed) res.status(503).json({ error: reason(error) });
    }
  });
}
