import { randomUUID } from 'node:crypto';
import type { Instructions } from '@cognidoc/apply';
import express from 'express';
import { log } from './logger';
import { askRequestSchema, planRequestSchema } from './schemas/routing';
import { createWiki } from './wiki';

/**
 * HTTP-обёртка над Вики. Фронт ходит сюда через прокси dev-сервера Vite,
 * поэтому CORS не нужен: для браузера это один origin.
 */

const BODY_LIMIT = '1mb';

export async function startServer(projectDir: string, port: number): Promise<void> {
  const wiki = await createWiki(projectDir);
  const app = express();

  app.use(express.json({ limit: BODY_LIMIT }));

  app.get('/api/health', (_request, response) => {
    response.json({ status: 'ok', pages: wiki.size() });
  });

  app.post('/api/reload', async (_request, response) => {
    response.json({ pages: await wiki.reload() });
  });

  /**
   * Готовые планы живут в памяти процесса и раздаются по ссылке.
   *
   * Ссылка нужна, чтобы CLI не пересылал мегабайт JSON в аргументе командной
   * строки. Хранилище намеренно невечное: план — это предложение, а не
   * артефакт, и пережить перезапуск сервиса ему незачем.
   */
  const builds = new Map<string, Instructions>();

  app.post('/api/plan', async (request, response) => {
    const parsed = planRequestSchema.safeParse(request.body);

    if (!parsed.success) {
      response.status(400).json({ error: 'Некорректный запрос', details: parsed.error.issues });
      return;
    }

    try {
      const instructions = await wiki.plan(parsed.data.task);
      const id = randomUUID();
      builds.set(id, instructions);

      log.info(`план ${id}: ${instructions.operations.length} операций`);

      response.json({
        id,
        url: `${request.protocol}://${request.get('host')}/build/${id}`,
        summary: instructions.summary,
        operations: instructions.operations.map((item) => ({
          op: item.op,
          target: item.op === 'install' ? item.packages.join(', ') : item.path,
          reason: item.reason ?? '',
        })),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Неизвестная ошибка';
      log.error(`план не составлен: ${message}`);
      response.status(502).json({ error: message });
    }
  });

  app.get('/build/:id', (request, response) => {
    const instructions = builds.get(request.params.id);

    if (!instructions) {
      response.status(404).json({ error: 'плана с таким идентификатором нет' });
      return;
    }

    response.json(instructions);
  });

  app.post('/api/ask', async (request, response) => {
    const parsed = askRequestSchema.safeParse(request.body);

    if (!parsed.success) {
      response.status(400).json({ error: 'Некорректный запрос', details: parsed.error.issues });
      return;
    }

    try {
      const result = await wiki.ask(parsed.data.question, parsed.data.history);
      response.json(result);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Неизвестная ошибка';
      log.error(`Ответ не получен: ${message}`);
      response.status(502).json({ error: message });
    }
  });

  app.listen(port, () => {
    log.info(`Вики слушает http://localhost:${port}, страниц в корпусе: ${wiki.size()}`);
  });
}
