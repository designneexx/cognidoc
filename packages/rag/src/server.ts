import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import {
  assertPlanTarget,
  assertSameTarget,
  workspaceRootId,
  type PlanTarget,
  type Instructions,
} from '@cognidoc/apply';
import { projectSettingsSchema } from '@cognidoc/config';
import type { CoreSettings, RagSettings, WorldSettings } from '@cognidoc/contracts';
import express from 'express';
import { registerAnomalies } from './anomalies/routes';
import { createResearchControl } from './chat/control';
import { registerChatRoutes } from './chat/routes';
import { parseDocumentation } from './corpus/load';
import { resolveSourceRoot } from './corpus/root';
import {
  registerChats,
  registerSharedHistory,
  registerWorldHistory,
  sharedHistory,
} from './history/routes';
import { historyScope, historyStore } from './history/store';
import { log } from './logger';
import { languageOf, type FileDiff } from './planner/diff';
import type { PlanEvent } from './planner/events';
import type { FileReport } from './planner/files';
import type { PlanBuildResult } from './planner/plan';
import { createNodeDocuments } from './research/nodeDocument';
import { registerNodeRoutes } from './research/nodeRoutes';
import { planRequestSchema } from './schemas/routing';
import { createWiki, type Wiki } from './wiki';
import { buildUrl, checkTarget, memberRoutes } from './world/member';
import { bindWorldNodeRequests } from './world/nodeRoutes';
import { worldRoutes } from './world/routes';

/**
 * HTTP-обёртка над Вики. Фронт ходит сюда через прокси dev-сервера Vite,
 * поэтому CORS не нужен: для браузера это один origin.
 *
 * Роут разговора один, и он потоковый. Прежде их было два — готовый ответ
 * и разбор, — и это разделение протекало в интерфейс: человек должен был
 * заранее решить, нужен ли ему «углублённый» ответ, хотя решение зависит
 * от вопроса, а не от намерения. Теперь режим выбирает сам сервис по ходу
 * дела, а клиент видит один поток событий.
 */

const BODY_LIMIT = '1mb';

/**
 * Что фронт получает о плане.
 *
 * Шаги идут первыми и обязательны: именно они отвечают «где и что менять».
 * Diff — вторым: это пара «было / стало», из которой фронт сам строит
 * сравнение. Считать diff здесь незачем: показ правки — дело браузера,
 * а серверу для этого пришлось бы держать разбор формата, подсветку
 * и нумерацию строк, которые больше нигде не нужны.
 */
export type PlanResponse = {
  target?: PlanTarget;
  summary: string;
  report: string;
  steps: InstructionStep[];
  operations: { op: string; target: string; reason: string }[];
  diffs: FileDiff[];
  /** Чего не хватило при отборе: честная причина неполного плана. */
  missing: string[];
  /** Состояние файлов: что прочитано, что частично, что недоступно. */
  files: FileReport[];
};

function toPlanResponse(result: PlanBuildResult): PlanResponse {
  const { instructions } = result;

  return {
    ...(instructions.target ? { target: instructions.target } : {}),
    summary: instructions.summary,
    report: result.report,
    steps: instructions.steps,
    operations: instructions.operations.map((item) => ({
      op: item.op,
      target: item.op === 'install' ? item.packages.join(', ') : item.path,
      reason: item.reason ?? '',
    })),
    diffs: result.diffs.map((diff) => ({ ...diff, language: languageOf(diff.path) })),
    missing: result.missing,
    files: result.files,
  };
}

type InstructionStep = Instructions['steps'][number];

export async function startServer(
  projectDir: string,
  port: number,
  settings: RagSettings = {},
  coreSettings?: CoreSettings,
  worldSettings: WorldSettings = {},
): Promise<void> {
  const app = await createApp(projectDir, settings, coreSettings, worldSettings);
  const local = worldSettings.world || worldSettings.universe;
  const server = local ? app.listen(port, '127.0.0.1') : app.listen(port);
  await once(server, 'listening');
  log.info('Cognidoc слушает http://' + (local ? '127.0.0.1' : 'localhost') + ':' + port);
}

export async function createApp(
  projectDir: string,
  settings: RagSettings = {},
  coreSettings?: CoreSettings,
  worldSettings: WorldSettings = {},
  instance?: Wiki,
): Promise<express.Express> {
  const { world, universe, galaxyName, tags, galaxies } = projectSettingsSchema.parse({
    world: worldSettings.world,
    universe: worldSettings.universe,
    galaxyName: worldSettings.galaxyName,
    ...(worldSettings.projectName !== undefined ? { projectName: worldSettings.projectName } : {}),
    tags: worldSettings.tags,
    galaxies: worldSettings.galaxies,
    ...(worldSettings.members !== undefined ? { members: worldSettings.members } : {}),
  });
  const app = express();

  app.use(['/api/chats', sharedHistory], express.json({ limit: '16mb' }));
  app.use(express.json({ limit: BODY_LIMIT }));
  const rootId = await workspaceRootId(projectDir);
  app.use('/api/chats', (request, response, next) => {
    if (request.query.chatScope !== undefined && request.query.chatScope !== app.locals.chatScope)
      return void response
        .status(412)
        .json({ error: 'Изменилась область чатов. Обновите список.' });
    next();
  });

  if (world && universe && galaxies) {
    const anomalyHistory = registerWorldHistory(app, settings, universe, galaxies, rootId);
    worldRoutes(app, universe, galaxies, settings, coreSettings?.concurrency, anomalyHistory);
    return app;
  }
  const wiki =
    instance ?? (await createWiki(projectDir, { settings, coreSettings, pinRoot: !!universe }));
  const target =
    universe && galaxyName
      ? {
          universe,
          galaxyName,
          projectId: wiki.index().config.projectId,
          rootId,
        }
      : undefined;
  if (target) memberRoutes(app, wiki, target, tags ?? [], projectDir);
  const { pool, config } = wiki.index();
  const scope = historyScope('galaxy', rootId, config.projectId, universe ?? '', galaxyName ?? '');
  app.locals.chatScope = scope;
  const history = historyStore(pool, scope);
  app.use('/api/chats', (request, response, next) => {
    if (request.query.rootId !== undefined && request.query.rootId !== rootId)
      return void response.status(409).json({ error: 'Открыта другая рабочая папка' });
    next();
  });
  registerChats(app, history);
  if (target) registerSharedHistory(app, pool, target);

  app.get('/api/health', (_request, response) => {
    response.json({
      status: 'ok',
      pages: wiki.size(),
      target,
      rootId,
      chats: true,
      chatScope: scope,
    });
  });

  app.get('/api/suggestions', async (_request, response) => {
    try {
      response.json({ suggestions: await wiki.suggestions() });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Неизвестная ошибка';
      log.error(`подсказки не выданы: ${message}`);
      response.status(503).json({ error: `Не удалось получить подсказки: ${message}` });
    }
  });

  app.post('/api/reload', async (request, response) => {
    if (request.query.rootId !== undefined && request.query.rootId !== rootId)
      return void response.status(409).json({ error: 'Открыта другая рабочая папка' });
    response.json({ pages: await wiki.reload() });
  });

  /**
   * Документация для фронта — из базы, в формате, который пишет ядро.
   *
   * Отдаётся текстом как хранится: повторно сериализовать 6–7 МБ на каждый
   * запрос незачем, и форма гарантированно та же, что у артефакта. Поколение
   * уходит в ETag: пока его не сменила новая публикация, браузер получает 304
   * и не перекачивает документацию заново.
   */
  app.get('/api/documentation', async (request, response) => {
    try {
      response.setHeader('X-Cognidoc-Chats', '1');
      if (request.query.rootId !== undefined && request.query.rootId !== rootId)
        return void response.status(409).json({ error: 'Открыта другая рабочая папка' });
      // MCP привязывает план к опубликованному поколению без временных страниц Вики.
      const stored =
        request.query.published === '1'
          ? await wiki.index().documentation()
          : await wiki.documentation();
      response.setHeader('X-Cognidoc-Plan-Context', '1');
      if (!stored) {
        response.setHeader('X-Source-Root', encodeURIComponent(resolve(projectDir)));
        response.status(404).json({ error: 'Документация ещё не опубликована в базе' });
        return;
      }

      const etag = `"${stored.generation}"`;
      response.setHeader('X-Cognidoc-Planner', 'outline-v1');
      const doc = parseDocumentation(stored.content);
      const sourceRoot = resolve(resolveSourceRoot(projectDir, doc).root);
      if (target) {
        await assertPlanTarget(sourceRoot, target);
        const recorded = doc.rootDir;
        if (recorded) await assertPlanTarget(recorded, target);
        response.setHeader('X-Cognidoc-Target', encodeURIComponent(JSON.stringify(target)));
      }
      response.setHeader('X-Source-Root', encodeURIComponent(sourceRoot));
      if (request.headers['if-none-match'] === etag) {
        response.status(304).end();
        return;
      }

      response.setHeader('ETag', etag);
      response.type('application/json').send(stored.content);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Неизвестная ошибка';
      log.error(`документация не выдана: ${message}`);
      response.status(503).json({ error: `База недоступна: ${message}` });
    }
  });

  app.get('/api/entity-source', async (request, response) => {
    const relPath = request.query.path;
    const name = request.query.name;
    const fromLine = Number(request.query.fromLine);

    if (
      typeof relPath !== 'string' ||
      typeof name !== 'string' ||
      !Number.isInteger(fromLine) ||
      fromLine < 1
    ) {
      response.status(400).json({ error: 'Некорректный путь, имя или номер строки сущности' });
      return;
    }

    try {
      const stored = await wiki.documentation();
      if (!stored) {
        response.status(404).json({ error: 'Документация ещё не опубликована в базе' });
        return;
      }

      const documentation = parseDocumentation(stored.content);
      const node = Object.values(documentation.pages ?? {})
        .flatMap((page) => page.nodes ?? [])
        .find(
          (item) => item.name === name && item.relPath === relPath && item.fromLine === fromLine,
        );

      if (!node || !node.toLine || node.toLine < node.fromLine!) {
        response.status(404).json({ error: 'Сущность не найдена в документации' });
        return;
      }

      const root = resolve(resolveSourceRoot(projectDir, documentation).root);
      const filePath = resolve(root, node.relPath!);
      const pathFromRoot = relative(root, filePath);
      if (
        pathFromRoot === '..' ||
        pathFromRoot.startsWith(`..${sep}`) ||
        isAbsolute(pathFromRoot)
      ) {
        response.status(400).json({ error: 'Путь сущности выходит за пределы проекта' });
        return;
      }

      const source = await readFile(filePath, 'utf8');
      const code = source
        .split(/\r?\n/)
        .slice(node.fromLine! - 1, node.toLine)
        .join('\n');
      response.json({ code });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Неизвестная ошибка';
      log.error(`код сущности не выдан: ${message}`);
      response.status(503).json({ error: 'Не удалось получить исходный код сущности' });
    }
  });

  // Встроенные тестовые Wiki могут не иметь пула. В обычном режиме ошибка
  // PostgreSQL прерывает сохранение и не подменяется локальным кэшем.
  const memory = instance && !pool ? new Map<string, Instructions>() : undefined;
  app.get('/api/builds', async (request, response) => {
    response.set('Cache-Control', 'no-store');
    if (request.query.rootId !== undefined && request.query.rootId !== rootId)
      return void response.json({ rootId, target, plans: [] });
    try {
      if (target) await assertPlanTarget(projectDir, target);
      const entries = memory
        ? [...memory].map(([id, entry]) => ({
            id,
            summary: entry.summary,
            operations: entry.operations.length,
          }))
        : await history.list();
      response.json({
        rootId,
        target,
        plans: entries
          .filter((item) => item.operations > 0)
          .map((item) => ({
            ...item,
            target,
            url: buildUrl(request.protocol + '://' + request.get('host'), item.id, target),
          })),
      });
    } catch {
      response.status(503).json({ error: 'Не удалось получить планы этой рабочей папки.' });
    }
  });

  /**
   * План правки потоком.
   *
   * Поток, а не готовый JSON: составление плана — это отбор файлов, чтение
   * исходников и один длинный ответ модели. Готовый ответ приходит через
   * десятки секунд, и всё это время клиент не знает, работает сервис или
   * повис. События те же, что у разговора, — `data: {...}\n\n`.
   *
   * Итоговый план уходит одним событием `done`: он же кладётся в хранилище
   * и раздаётся по ссылке, чтобы CLI мог его применить.
   */
  app.post('/api/plan', async (request, response) => {
    const parsed = planRequestSchema.safeParse(request.body);

    if (!parsed.success) {
      response.status(400).json({ error: 'Некорректный запрос', details: parsed.error.issues });
      return;
    }

    try {
      checkTarget(target, request.body.target);
      const paths: unknown = request.body.foreignPaths;
      if (
        paths !== undefined &&
        (!target ||
          !request.body.target ||
          !Array.isArray(paths) ||
          paths.length > 64 ||
          paths.some((path) => typeof path !== 'string' || path.length > 4096))
      )
        throw new Error('Неверная область файлов соседних галактик');
      if (
        request.body.scope !== undefined ||
        request.body.targetGalaxy !== undefined ||
        request.body.targetProject !== undefined ||
        request.body.targets !== undefined
      )
        throw new Error('Область поиска и выбор галактики доступны на мировом сервисе');
      if (
        request.body.worldContext !== undefined &&
        (!target ||
          !request.body.target ||
          typeof request.body.worldContext !== 'string' ||
          request.body.worldContext.length > 12000)
      )
        throw new Error('Контекст вселенной требует подтверждения цели');
      if (target) await assertPlanTarget(projectDir, target);
    } catch (error) {
      response
        .status(409)
        .json({ error: error instanceof Error ? error.message : 'Неверная цель' });
      return;
    }
    response.status(200);
    response.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    response.setHeader('Cache-Control', 'no-cache, no-transform');
    response.setHeader('Connection', 'keep-alive');
    response.setHeader('X-Accel-Buffering', 'no');
    response.flushHeaders();

    let alive = true;
    const control = createResearchControl();
    const keepAlive = setInterval(() => {
      if (alive) response.write(': keep-alive\n\n');
    }, 15_000);

    response.on('close', () => {
      alive = false;
      clearInterval(keepAlive);
      if (!response.writableEnded) control.stop();
    });

    const send = (
      event:
        | PlanEvent
        | { type: 'done'; target?: PlanTarget; id: string; url: string; plan: PlanResponse }
        | {
            type: 'done';
            target?: PlanTarget;
            id: string;
            plan: PlanResponse;
            sources: PlanBuildResult['sources'];
          }
        | { type: 'error'; message: string },
    ): void => {
      if (alive && !response.writableEnded) response.write(`data: ${JSON.stringify(event)}\n\n`);
    };

    try {
      const outline = parsed.data.mode === 'outline' ? parsed.data : undefined;
      const result = await wiki.plan(parsed.data.task, send, {
        control,
        outline,
        context: parsed.data.context,
        target,
        worldContext: request.body.worldContext,
        foreignPaths: request.body.foreignPaths,
      });
      if (!alive || control.signal.aborted) return;
      if (target) {
        await assertPlanTarget(projectDir, target);
        result.instructions.target = target;
      }
      const id = randomUUID();
      const payload = toPlanResponse(result);
      // План агента не содержит исполняемых операций и не попадает в Explorer.
      if (outline) {
        send({ type: 'done', target, id, plan: payload, sources: result.sources });
        return;
      }
      const url = buildUrl(request.protocol + '://' + request.get('host'), id, target);

      if (memory) memory.set(id, result.instructions);
      else await history.publish(id, result.instructions);

      log.info(
        `план ${id}: ${payload.steps.length} шагов, ${payload.diffs.length} изменённых файлов`,
      );

      send({ type: 'done', target, id, url, plan: payload });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Неизвестная ошибка';
      log.error(`план не составлен: ${message}`);
      send({ type: 'error', message });
    } finally {
      clearInterval(keepAlive);
      if (!response.writableEnded) response.end();
    }
  });

  /**
   * Готовый план по ссылке.
   *
   * Нужен CLI: применять правку надо из терминала, а не из браузера, и
   * передавать мегабайт JSON аргументом командной строки нельзя. Отдаётся
   * ровно тот формат, который читает `loadInstructions`, — с путями
   * и содержимым, иначе применять будет нечего.
   */
  app.get('/build/:id', async (request, response) => {
    const instructions = memory
      ? memory.get(request.params.id)
      : await history.plan(request.params.id);

    if (!instructions) {
      response.status(404).json({ error: 'плана с таким идентификатором нет' });
      return;
    }

    if (target || instructions.target) {
      try {
        assertSameTarget(instructions.target, target);
        if (
          !target ||
          (request.query.galaxyName ?? request.query.projectName) !== target.galaxyName ||
          (request.query.galaxyName !== undefined && request.query.projectName !== undefined) ||
          request.query.projectId !== target.projectId ||
          request.query.rootId !== target.rootId
        )
          throw new Error('Проверьте идентификаторы галактики в ссылке на план');
        await assertPlanTarget(projectDir, target);
      } catch (error) {
        response
          .status(409)
          .json({ error: error instanceof Error ? error.message : 'Неверная цель' });
        return;
      }
    }
    response.json(instructions);
  });

  /**
   * Разговор потоком.
   *
   * SSE, а не обычный JSON: ответ приходит по мере написания, и на длинном
   * вопросе его объём больше контекстного окна модели. Отдать это одним
   * ответом значит держать клиента перед пустым экраном минуты и упереться
   * в таймаут прокси. Событие — одна строка `data: {...}\n\n`.
   */
  registerChatRoutes(app, wiki);
  bindWorldNodeRequests(app, target, wiki.index());
  registerAnomalies(app, wiki.index(), projectDir, scope, settings, galaxyName);
  registerNodeRoutes(app, createNodeDocuments(wiki.index(), projectDir, coreSettings));

  return app;
}
