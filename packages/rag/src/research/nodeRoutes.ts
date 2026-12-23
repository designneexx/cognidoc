import type { DeepNodeEvent } from '@cognidoc/contracts';
import type { Express, Response } from 'express';
import { z } from 'zod';
import { openStream } from '../chat/routes';
import type { createNodeDocuments, NodeEvent } from './nodeDocument';

const requestSchema = z
  .object({
    nodeId: z.string().trim().min(1).max(256),
    generatedAt: z.string().trim().min(1).max(100),
  })
  .strict();
const stopSchema = z.object({ runId: z.string().uuid() }).strict();
const deepSchema = requestSchema.extend({
  ...stopSchema.shape,
  version: z.string().min(1).max(256),
  selected: z.array(requestSchema.shape.nodeId),
});

// Ошибки транспорта и файловой системы могут содержать приватный адрес.
function messageOf(error: unknown) {
  const message = error instanceof Error ? error.message : '';
  return message && !/[a-z]+:\/\/|[a-z]:[\\/]|api[_ -]?key|password|bearer|sk-/i.test(message)
    ? message.slice(0, 500)
    : 'Не удалось исследовать узел. Проверьте доступ к исходникам, модели и базе.';
}

type Send = (event: NodeEvent | DeepNodeEvent) => void;
async function stream(response: Response, run: (send: Send, signal: AbortSignal) => Promise<void>) {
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
  const send: Send = (event) => {
    if (alive()) response.write('data: ' + JSON.stringify(event) + '\n\n');
  };
  try {
    await run(send, connection.signal);
  } catch (error) {
    send({ type: 'error', message: messageOf(error) });
  } finally {
    clearInterval(heartbeat);
    if (alive()) response.end();
  }
}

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
    await stream(response, (send, signal) => documentNode(input.data, send, signal));
  });

  app.post('/api/node-research/deep/plan', async (request, response) => {
    const input = requestSchema.safeParse(request.body);
    if (!input.success) {
      response.status(400).json({ error: 'Нужны идентификатор узла и версия графа.' });
      return;
    }
    try {
      response.json(await documentNode.plan(input.data));
    } catch (error) {
      response.status(409).json({ error: messageOf(error) });
    }
  });

  app.post('/api/node-research/deep', async (request, response) => {
    const input = deepSchema.safeParse(request.body);
    if (!input.success) {
      response.status(400).json({ error: 'Некорректный выбор для глубокого разбора.' });
      return;
    }
    await stream(response, (send, signal) => documentNode.deep(input.data, send, signal));
  });

  app.post('/api/node-research/deep/stop', (request, response) => {
    const input = stopSchema.safeParse(request.body);
    if (!input.success) {
      response.status(400).json({ error: 'Нужен идентификатор запуска.' });
      return;
    }
    response.json({ stopped: documentNode.stop(input.data.runId) });
  });
}
