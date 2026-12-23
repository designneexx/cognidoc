import { isAbsolute, relative } from 'node:path';
import { createParser } from 'eventsource-parser';
import { z } from 'zod';
import type { DocumentationSource } from '../docs/load';

const snapshot = z.object({
  path: z.string().min(1),
  sha256: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .nullable(),
});
const step = z.object({
  file: z.string(),
  title: z.string(),
  action: z.string(),
  entity: z.string().optional(),
  place: z.string().optional(),
  why: z.string().optional(),
});
const completedPlan = z.object({
  type: z.literal('done'),
  id: z.string().uuid(),
  plan: z.object({
    summary: z.string(),
    steps: z.array(step),
    operations: z.array(z.never()).max(0),
    missing: z.array(z.string()),
    files: z.array(z.object({ path: z.string(), content: z.string(), editable: z.boolean() })),
  }),
  sources: z.array(snapshot),
});
export type Outline = z.infer<typeof completedPlan>;
export type RagBridge = ReturnType<typeof createRagBridge>;

function localOrigin(raw: string): string {
  const url = new URL(raw);
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  ) {
    throw new Error(
      'COGNIDOC_RAG_URL должен указывать на локальный корень RAG без учётных данных.',
    );
  }
  return url.origin;
}

/** События маршрута /api/plan. Сводка и промежуточные шаги ещё могут измениться. */
async function readOutline(response: Response, onStage: (note: string) => void): Promise<Outline> {
  if (
    !response.ok ||
    !response.body ||
    !response.headers.get('content-type')?.startsWith('text/event-stream')
  )
    throw new Error('RAG не открыл поток плана (HTTP ' + response.status + ').');
  let done: Outline | undefined;
  const decoder = new TextDecoder();
  const parser = createParser({
    onEvent({ data }) {
      const event = JSON.parse(data);
      if (event.type === 'error') throw new Error(String(event.message));
      if (event.type === 'stage' && typeof event.note === 'string') onStage(event.note);
      if (event.type === 'done') done = completedPlan.parse(event);
    },
  });
  const reader = response.body.getReader();
  try {
    while (!done) {
      const chunk = await reader.read();
      if (chunk.done) throw new Error('RAG завершил поток без итогового плана.');
      parser.feed(decoder.decode(chunk.value, { stream: true }));
    }
    return done;
  } finally {
    await reader.cancel().catch(() => {});
  }
}

/** Проект и адрес фиксирует клиент MCP при запуске. Модель не выбирает сервер или каталог. */
export function createRagBridge(projectDir: string, raw: string) {
  const base = localOrigin(raw);
  async function publication(method: 'GET' | 'HEAD', signal?: AbortSignal) {
    const response = await fetch(base + '/api/documentation?published=1', {
      method,
      redirect: 'error',
      signal: signal ?? AbortSignal.timeout(30000),
    });
    const root = decodeURIComponent(response.headers.get('x-source-root') ?? '');
    const generation = response.headers.get('etag')?.match(/^"([^"]+)"$/)?.[1];
    if (
      !response.ok ||
      !generation ||
      response.headers.get('x-cognidoc-planner') !== 'outline-v1' ||
      !isAbsolute(root) ||
      relative(root, projectDir)
    ) {
      await response.body?.cancel();
      throw new Error(
        'RAG не подтвердил публикацию для этой рабочей папки или не поддерживает outline-v1. Проверьте сервер и корень проекта.',
      );
    }
    return { generation, response };
  }
  const documents: DocumentationSource = {
    generation: async () => (await publication('HEAD')).generation,
    documentation: async () => {
      const { generation, response } = await publication('GET');
      return { generation, content: await response.text() };
    },
  };
  return {
    documents,
    close: async () => {},
    generation: async (signal: AbortSignal) => (await publication('HEAD', signal)).generation,
    async plan(
      task: string,
      generation: string,
      signal: AbortSignal,
      onStage: (note: string) => void,
      context?: string,
    ) {
      const response = await fetch(base + '/api/plan', {
        method: 'POST',
        redirect: 'error',
        signal,
        headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
        body: JSON.stringify({ mode: 'outline', workspace: projectDir, generation, task, context }),
      });
      return readOutline(response, onStage);
    },
  };
}
