import type { RagSettings, WorldMember } from '@cognidoc/contracts';
import type { Express, Response } from 'express';
import { z } from 'zod';
import { registerWorldSearch } from '../anomalies/chat';
import type { AnomalyHistory } from '../anomalies/history';
import { registerWorldAnomalies } from '../anomalies/routes';
import { openStream } from '../chat/routes';
import { loadRagConfig } from '../config';
import { askRequestSchema, planRequestSchema } from '../schemas/routing';
import { worldChat } from './chat';
import { reason, worldClient } from './client';
import { registerWorldGraph } from './graph';
import { registerWorldNodeRoutes } from './nodeRoutes';
import { planGalaxies, planPins } from './plans';
import { query, scope, type WorldScope } from './search';
import { registerWorkspaceRoutes } from './workspace';

function untilClose(res: Response) {
  const control = new AbortController();
  res.once('close', () => control.abort());
  return control.signal;
}

export function worldRoutes(
  app: Express,
  universe: string,
  members: WorldMember[],
  settings: RagSettings,
  concurrency = 4,
  history?: AnomalyHistory,
) {
  const config = loadRagConfig(settings);
  const client = worldClient(universe, concurrency, config.requestTimeoutMs);
  const byName = new Map(members.map((member) => [member.galaxyName, member]));
  registerWorkspaceRoutes(app, members, client);
  registerWorldNodeRoutes(app, byName, client);
  registerWorldAnomalies(app, byName, client);
  if (history) registerWorldSearch(app, history, byName, client, config.historyTurns);
  registerWorldGraph(app, universe, members, client);
  const galaxies = members.map(({ galaxyName, tags }) => ({ galaxyName, tags: tags ?? [] }));
  function selected(area: WorldScope, res: Response) {
    if (area === 'all') return members;
    const member = byName.get(area.galaxyName);
    if (member) return [member];
    res.status(404).json({ error: 'Неизвестная галактика ' + area.galaxyName });
    return undefined;
  }
  app.get('/api/health', (_req, res) => {
    res.json({
      status: 'ok',
      world: true,
      chats: true,
      chatScope: app.locals.chatScope,
      universe,
      galaxies,
    });
  });
  app.get('/api/world/overview', async (_req, res) => {
    const signal = untilClose(res);
    const rows = await Promise.all(
      members.map(async (member, i) => {
        const galaxy = galaxies[i]!;
        try {
          const doc = await client.info(member, signal);
          return {
            ...galaxy,
            galaxy: doc.galaxy,
            overview: doc.overview,
            purpose: doc.purpose,
            generation: doc.generation,
            summary: doc.summary,
            tags: member.tags ?? doc.tags,
          };
        } catch (error) {
          return { ...galaxy, error: reason(error) };
        }
      }),
    );
    const failures = rows.flatMap((row) =>
      'error' in row && row.error ? [{ galaxyName: row.galaxyName, error: row.error }] : [],
    );
    if (!signal.aborted)
      res.json({ universe, galaxies: rows, partial: !!failures.length, failures });
  });

  app.post('/api/search', async (req, res) => {
    const request = z.object({ query, scope }).safeParse(req.body);
    if (!request.success)
      return void res.status(400).json({ error: 'Укажите запрос и область поиска' });
    const selection = selected(request.data.scope, res);
    if (!selection) return;
    const signal = untilClose(res);
    try {
      const { result } = await client.search(selection, request.data.query, signal);
      if (!signal.aborted) res.json(result);
    } catch (error) {
      if (!signal.aborted) res.status(503).json({ error: reason(error) });
    }
  });

  app.post(['/api/chat', '/api/plan'], async (req, res) => {
    const planning = req.path.replace(/\/$/u, '') === '/api/plan';
    const area = scope.safeParse(req.body?.scope);
    const parsed = planning
      ? planRequestSchema.safeParse(req.body)
      : askRequestSchema.safeParse(req.body);
    if (!area.success || !parsed.success)
      return void res.status(400).json({ error: 'Проверьте запрос и укажите область поиска' });
    const selection = selected(area.data, res);
    if (!selection) return;
    const data = parsed.data;
    const pins = 'task' in data ? planPins(req.body, area.data, members, data) : undefined;
    if (planning && !pins)
      return void res.status(400).json({ error: 'Проверьте имя и привязку целевой галактики.' });
    const signal = untilClose(res);
    const send = (event: object) => {
      if (!signal.aborted && !res.writableEnded)
        res.write('data: ' + JSON.stringify(event) + '\n\n');
    };
    openStream(res);
    const keepAlive = setInterval(() => {
      if (!signal.aborted) res.write(': keep-alive\n\n');
    }, 15000);
    try {
      if ('question' in data) {
        await worldChat(client, selection, data, settings, config, signal, send);
        return;
      }
      const search = await client.search(selection, data.task, signal);
      const { result } = search;
      send({ type: 'world', ...result });
      if (pins) {
        await planGalaxies({
          client,
          universe,
          members,
          config,
          settings,
          request: data,
          pins,
          search,
          signal,
          send,
        });
      }
    } catch (error) {
      send({ type: 'error', message: reason(error) });
    } finally {
      clearInterval(keepAlive);
      if (!res.writableEnded) res.end();
    }
  });
}
