import type { Express } from 'express';
import { z } from 'zod';
import { openStream } from '../chat/routes';
import type { createNodeDocuments } from './nodeDocument';

const requestSchema = z
  .object({
    nodeId: z.string().trim().min(1).max(256),
    generatedAt: z.string().trim().min(1).max(100),
  })
  .strict();

export function registerNodeRoutes(
  app: Express,
  documentNode: ReturnType<typeof createNodeDocuments>,
): void {
  app.post('/api/node-research', async (request, response) => {
    const input = requestSchema.safeParse(request.body);
    if (!input.success) {
      response.status(400).json({ error: 'Нужны идентификатор узла и версия графа.' });
      return;
    }
    openStream(response);
    const connection = new AbortController();
    const alive = () => !response.destroyed && !response.writableEnded;
    const heartbeat = setInterval(() => {
      if (alive()) response.write(': keep-alive\n\n');
    }, 15000);
    response.once('close', () => {
      clearInterval(heartbeat);
      connection.abort();
    });
    const send: Parameters<typeof documentNode>[1] = (event) => {
      if (alive()) response.write('data: ' + JSON.stringify(event) + '\n\n');
    };
    try {
      await documentNode(input.data, send, connection.signal);
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      // Ошибки транспорта и файловой системы могут содержать приватный адрес.
      send({
        type: 'error',
        message:
          message && !/[a-z]+:\/\/|[a-z]:[\\/]|api[_ -]?key|password|bearer|sk-/i.test(message)
            ? message.slice(0, 500)
            : 'Не удалось исследовать узел. Проверьте доступ к исходникам, модели и базе.',
      });
    } finally {
      clearInterval(heartbeat);
      if (alive()) response.end();
    }
  });
}
