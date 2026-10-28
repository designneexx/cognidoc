import express from 'express';
import { log } from './logger';
import { askRequestSchema } from './schemas/routing';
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
