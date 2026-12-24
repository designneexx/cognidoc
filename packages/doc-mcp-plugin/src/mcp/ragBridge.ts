import { isAbsolute, relative } from 'node:path';
import {
  assertPlanTarget,
  assertSameTarget,
  planTargetSchema,
  workspaceRootId,
  type PlanTarget,
} from '@cognidoc/apply';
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
  target: planTargetSchema.optional(),
  plan: z.object({
    target: planTargetSchema.optional(),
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
export function createRagBridge(projectDir: string, raw: string, worldGalaxy?: string) {
  const base = localOrigin(raw);
  const endpoint = new URL('/api/documentation?published=1', base);
  if (worldGalaxy) endpoint.searchParams.set('galaxyName', worldGalaxy);
  // История, снимки и кеш документов привязаны к одному участнику на весь сеанс MCP.
  let pinned: { target?: PlanTarget; world: boolean } | undefined;
  async function publication(method: 'GET' | 'HEAD', signal?: AbortSignal) {
    if (!worldGalaxy) endpoint.searchParams.set('rootId', await workspaceRootId(projectDir));
    const response = await fetch(endpoint.href, {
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
    try {
      const header = response.headers.get('x-cognidoc-target');
      const target =
        header === null
          ? undefined
          : planTargetSchema.parse(JSON.parse(decodeURIComponent(header)));
      if (worldGalaxy && target?.galaxyName !== worldGalaxy) {
        throw new Error('RAG не подтвердил выбранный COGNIDOC_WORLD_GALAXY.');
      }
      if (target) await assertPlanTarget(projectDir, target);
      const world = !!worldGalaxy || response.headers.get('x-cognidoc-world') === '1';
      if (world && !target) throw new Error('Вселенной не удалось подтвердить галактику.');
      if (pinned) {
        assertSameTarget(pinned.target, target);
        if (pinned.world !== world) throw new Error('Изменился режим подключения RAG.');
      } else pinned = { target, world };
      return { generation, response };
    } catch (error) {
      await response.body?.cancel();
      throw error;
    }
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
      if (!pinned) await publication('HEAD', signal);
      const target = pinned?.target;
      const response = await fetch(base + '/api/plan', {
        method: 'POST',
        redirect: 'error',
        signal,
        headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
        body: JSON.stringify({
          mode: 'outline',
          workspace: projectDir,
          generation,
          task,
          context,
          target,
          ...(pinned?.world ? { targetGalaxy: target?.galaxyName, scope: 'all' } : {}),
        }),
      });
      const outline = await readOutline(response, onStage);
      assertSameTarget(target, outline.target);
      assertSameTarget(target, outline.plan.target);
      return outline;
    },
  };
}
