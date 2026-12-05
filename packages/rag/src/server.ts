import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import type { Instructions } from '@cognidoc/apply';
import type { RagSettings } from '@cognidoc/contracts';
import express from 'express';
import type { ChatEvent } from './chat/events';
import { log } from './logger';
import { languageOf, type FileDiff } from './planner/diff';
import type { PlanEvent } from './planner/events';
import type { FileReport } from './planner/files';
import type { PlanBuildResult } from './planner/plan';
import { askRequestSchema, planRequestSchema } from './schemas/routing';
import { createWiki } from './wiki';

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
): Promise<void> {
  const wiki = await createWiki(projectDir, { settings });
  const app = express();

  app.use(express.json({ limit: BODY_LIMIT }));

  app.get('/api/health', (_request, response) => {
    response.json({ status: 'ok', pages: wiki.size() });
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

  app.post('/api/reload', async (_request, response) => {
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
      const stored = await wiki.documentation();
      if (!stored) {
        response.status(404).json({ error: 'Документация ещё не опубликована в базе' });
        return;
      }

      const etag = `"${stored.generation}"`;
      response.setHeader('X-Source-Root', encodeURIComponent(projectDir));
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

      const documentation = JSON.parse(stored.content) as {
        pages?: Record<
          string,
          {
            nodes?: Array<{
              name?: string;
              relPath?: string;
              fromLine?: number;
              toLine?: number;
            }>;
          }
        >;
      };
      const node = Object.values(documentation.pages ?? {})
        .flatMap((page) => page.nodes ?? [])
        .find(
          (item) =>
            item.name === name && item.relPath === relPath && item.fromLine === fromLine,
        );

      if (!node || !node.toLine || node.toLine < node.fromLine!) {
        response.status(404).json({ error: 'Сущность не найдена в документации' });
        return;
      }

      const root = resolve(projectDir);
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
      const code = source.split(/\r?\n/).slice(node.fromLine! - 1, node.toLine).join('\n');
      response.json({ code });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Неизвестная ошибка';
      log.error(`код сущности не выдан: ${message}`);
      response.status(503).json({ error: 'Не удалось получить исходный код сущности' });
    }
  });

  /**
   * Готовые планы живут в памяти процесса и раздаются по ссылке.
   *
   * Ссылка нужна, чтобы CLI не пересылал мегабайт JSON в аргументе командной
   * строки. Хранилище намеренно невечное: план — это предложение, а не
   * артефакт, и пережить перезапуск сервиса ему незачем.
   *
   * Хранятся инструкции целиком, а не `PlanResponse`. Фронт показывает
   * операции сводкой — «что изменится», — и в ней нет ни пути, ни содержимого;
   * применить такую сводку нельзя. Разница обнаружилась бы в худший момент:
   * человек жмёт «применить», а CLI отбрасывает всё как неполное.
   */
  const builds = new Map<string, Instructions>();

  app.get('/api/builds', (request, response) => {
    response.json({
      plans: [...builds].map(([id, instructions]) => ({
        id,
        url: `${request.protocol}://${request.get('host')}/build/${id}`,
        summary: instructions.summary,
      })),
    });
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

    response.status(200);
    response.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    response.setHeader('Cache-Control', 'no-cache, no-transform');
    response.setHeader('Connection', 'keep-alive');
    response.setHeader('X-Accel-Buffering', 'no');
    response.flushHeaders();

    let alive = true;
    const keepAlive = setInterval(() => {
      if (alive) response.write(': keep-alive\n\n');
    }, 15_000);

    response.on('close', () => {
      alive = false;
      clearInterval(keepAlive);
    });

    const send = (
      event:
        | PlanEvent
        | { type: 'done'; id: string; url: string; plan: PlanResponse }
        | { type: 'error'; message: string },
    ): void => {
      if (alive && !response.writableEnded) response.write(`data: ${JSON.stringify(event)}\n\n`);
    };

    try {
      const result = await wiki.plan(parsed.data.task, send);
      const id = randomUUID();
      const payload = toPlanResponse(result);
      const url = `${request.protocol}://${request.get('host')}/build/${id}`;

      builds.set(id, result.instructions);

      log.info(
        `план ${id}: ${payload.steps.length} шагов, ${payload.diffs.length} изменённых файлов`,
      );

      send({ type: 'done', id, url, plan: payload });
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
  app.get('/build/:id', (request, response) => {
    const instructions = builds.get(request.params.id);

    if (!instructions) {
      response.status(404).json({ error: 'плана с таким идентификатором нет' });
      return;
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
  app.post('/api/chat', async (request, response) => {
    const parsed = askRequestSchema.safeParse(request.body);

    if (!parsed.success) {
      response.status(400).json({ error: 'Некорректный запрос', details: parsed.error.issues });
      return;
    }

    response.status(200);
    response.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    response.setHeader('Cache-Control', 'no-cache, no-transform');
    response.setHeader('Connection', 'keep-alive');
    // Прокси иначе буферизует поток, и клиент получит всё разом в конце.
    response.setHeader('X-Accel-Buffering', 'no');
    response.flushHeaders();

    let alive = true;
    const keepAlive = setInterval(() => {
      if (!alive) return;
      response.write(': keep-alive\n\n');
    }, 15_000);

    /**
     * Обрыв клиента ловим на ответе, а не на запросе.
     *
     * У IncomingMessage событие 'close' наступает, когда дочитано тело запроса,
     * то есть сразу после разбора JSON. Подписавшись на него, поток гас бы
     * до первого слова, а соединение висело бы до таймаута.
     */
    response.on('close', () => {
      alive = false;
      clearInterval(keepAlive);
    });

    const send = (event: ChatEvent): void => {
      if (alive && !response.writableEnded) response.write(`data: ${JSON.stringify(event)}\n\n`);
    };

    try {
      await wiki.chat(parsed.data.question, send, {
        ...(parsed.data.history ? { history: parsed.data.history } : {}),
        mode: parsed.data.mode,
        isAlive: () => alive,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Неизвестная ошибка';
      log.error(`Ответ не получен: ${message}`);
      send({ type: 'error', message });
    } finally {
      clearInterval(keepAlive);
      if (!response.writableEnded) response.end();
    }
  });

  app.listen(port, () => {
    log.info(`Вики слушает http://localhost:${port}, страниц в корпусе: ${wiki.size()}`);
  });
}
