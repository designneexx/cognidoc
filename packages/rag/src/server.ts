import { randomUUID } from 'node:crypto';
import type { Instructions } from '@cognidoc/apply';
import express from 'express';
import type { ChatEvent } from './chat/events';
import { log } from './logger';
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
