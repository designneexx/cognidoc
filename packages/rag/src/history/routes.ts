import type { PlanTarget } from '@cognidoc/apply';
import type { RagSettings, WorldMember } from '@cognidoc/contracts';
import type { Express, Request, Response } from 'express';
import pg from 'pg';
import { z } from 'zod';
import { log } from '../logger';
import { historyScope, historyStore, type HistoryStore } from './store';

const idSchema = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const version = z.number().int().safe().nonnegative();
const cursor = z.string().regex(/^\d+$/).transform(Number).pipe(version);
const turn = z
  .object({
    role: z.enum(['user', 'assistant']),
    content: z.string(),
  })
  .passthrough()
  .transform((value) => {
    // Право управлять активным исследованием остаётся у запустившего его клиента.
    delete value.run;
    delete value.controlToken;
    return value;
  });
const write = z.object({
  revision: version,
  chat: z.object({
    id: idSchema,
    mode: z.enum(['ask', 'reasoning', 'askShort', 'plan']),
    title: z.string().max(512),
    pinned: z.boolean(),
    createdAt: version,
    updatedAt: version,
    messages: z.array(turn),
    draft: z.string(),
    world: z
      .object({ scope: z.union([z.literal('all'), z.object({ galaxyName: z.string().min(1) })]) })
      .passthrough()
      .optional(),
  }),
});

function unavailable(res: Response) {
  res
    .status(503)
    .json({ error: 'Не удалось открыть историю в PostgreSQL. Изменения не сохранены.' });
}

export function registerChats(
  app: Express,
  db: HistoryStore | ((req: Request) => HistoryStore),
  path = '/api/chats',
) {
  const store = (req: Request) => (typeof db === 'function' ? db(req) : db);
  const item = path + '/:id';
  app.get(path, async (req, res) => {
    const after = cursor.safeParse(req.query.after ?? '0');
    if (!after.success) return void res.status(400).json({ error: 'Неверная версия истории' });
    res.set('Cache-Control', 'no-store');
    try {
      res.json(await store(req).changes(after.data));
    } catch {
      unavailable(res);
    }
  });
  async function save(req: Request, res: Response) {
    const id = idSchema.safeParse(req.params.id);
    const parsed =
      req.method === 'PUT'
        ? write.safeParse(req.body)
        : z
            .object({ revision: cursor, chat: z.null() })
            .safeParse({ revision: req.query.revision, chat: null });
    if (!id.success || !parsed.success || (parsed.data.chat && parsed.data.chat.id !== id.data))
      return void res.status(400).json({ error: 'Проверьте формат чата и его версию' });
    try {
      const result = await store(req).save(id.data, parsed.data.revision, parsed.data.chat);
      res.status(result.ok ? 200 : 409).json(result.record);
    } catch {
      unavailable(res);
    }
  }
  app.put(item, save);
  app.delete(item, save);
}

export const sharedHistory = '/api/world/member/chats';
const header = 'X-Cognidoc-History';
function binding(universe: string, galaxyName: string) {
  return historyScope('world-history', universe, galaxyName);
}

/** Совместимость с центральным сервисом без собственной БД. Личное хранилище
 * участника и делегированная история мирового интерфейса всегда разделены. */
export function registerSharedHistory(app: Express, pool: pg.Pool, target: PlanTarget) {
  const key = binding(target.universe, target.galaxyName);
  app.use(sharedHistory, (req, res, next) => {
    if (req.get(header) !== key || !/^[0-9a-f]{64}$/.test(req.get('X-Cognidoc-Chat-Scope') ?? ''))
      return void res.sendStatus(409);
    res.set(header, key);
    next();
  });
  registerChats(
    app,
    (req) =>
      historyStore(
        pool,
        historyScope(key, target.rootId, target.projectId, req.get('X-Cognidoc-Chat-Scope')!),
      ),
    sharedHistory,
  );
}

export function registerWorldHistory(
  app: Express,
  settings: RagSettings,
  universe: string,
  galaxies: WorldMember[],
  rootId: string,
) {
  const url = settings.database?.url ?? process.env['COGNIDOC_DATABASE_URL']?.trim();
  const namespace = historyScope(
    'world',
    universe,
    rootId,
    ...galaxies.map((item) => item.galaxyName).sort(),
  );
  app.locals.chatScope = namespace;
  if (url) {
    const pool = new pg.Pool({
      connectionString: url,
      max: 4,
      allowExitOnIdle: true,
      connectionTimeoutMillis: settings.database?.connectionTimeoutMs ?? 5000,
    });
    pool.on('error', () => log.error('Потеряно соединение с базой истории вселенной'));
    registerChats(app, historyStore(pool, namespace));
    return;
  }
  // Никакого переключения на соседнюю базу при сбое — это разделило бы историю.
  const owner = [...galaxies].sort((a, b) =>
    a.galaxyName < b.galaxyName ? -1 : a.galaxyName > b.galaxyName ? 1 : 0,
  )[0]!;
  const key = binding(universe, owner.galaxyName);
  app.all(['/api/chats', '/api/chats/:id'], async (req, res) => {
    const id = req.params.id;
    if (
      (id !== undefined && !idSchema.safeParse(id).success) ||
      !(id ? ['PUT', 'DELETE'].includes(req.method) : req.method === 'GET')
    )
      return void res.sendStatus(400);
    const endpoint = new URL(sharedHistory + (id ? '/' + id : ''), owner.url);
    endpoint.search = new URL(req.originalUrl, 'http://localhost').search;
    try {
      const response = await fetch(endpoint, {
        method: req.method,
        redirect: 'error',
        signal: AbortSignal.timeout(15000),
        headers: {
          'Content-Type': 'application/json',
          [header]: key,
          'X-Cognidoc-Chat-Scope': namespace,
        },
        ...(req.method === 'PUT' ? { body: JSON.stringify(req.body) } : {}),
      });
      if (response.headers.get(header) !== key || ![200, 400, 409].includes(response.status)) {
        await response.body?.cancel();
        return unavailable(res);
      }
      res
        .set('Cache-Control', 'no-store')
        .status(response.status)
        .json(await response.json());
    } catch {
      unavailable(res);
    }
  });
}
