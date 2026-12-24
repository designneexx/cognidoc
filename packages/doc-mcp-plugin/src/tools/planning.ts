import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { assertNoLinks, assertPlanTarget, resolveInside } from '@cognidoc/apply';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { RequestHandlerExtra } from '@modelcontextprotocol/sdk/shared/protocol.js';
import type { ServerNotification, ServerRequest } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import type { Outline, RagBridge } from '../mcp/ragBridge';
import { guard } from '../mcp/result';
import type { UsageLog } from '../mcp/usage';

type Extra = RequestHandlerExtra<ServerRequest, ServerNotification>;
const check = z.object({
  name: z.string().trim().min(1).max(180),
  outcome: z.enum(['passed', 'failed', 'skipped', 'cancelled']),
  detail: z.string().max(1200).optional(),
});
type Check = z.infer<typeof check>;
type Session = {
  outline: Outline;
  task: string;
  goal: string;
  key: string;
  generation: string;
  checks: Check[];
};

async function inspect(root: string, session: Session, generation: string, signal: AbortSignal) {
  if (session.outline.target) await assertPlanTarget(root, session.outline.target);
  const files = [];
  for (const { path, sha256 } of session.outline.sources) {
    signal.throwIfAborted();
    const file = resolveInside(root, path);
    await assertNoLinks(root, file);
    let actual: string | null = null;
    try {
      actual = createHash('sha256')
        .update(await readFile(file, { signal }))
        .digest('hex');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const state =
      actual === sha256
        ? 'unchanged'
        : actual === null
          ? 'deleted'
          : sha256 === null
            ? 'created'
            : 'modified';
    files.push({ path, state, base: sha256, current: actual });
  }
  const stale = session.generation !== generation || files.some((f) => f.state !== 'unchanged');
  return {
    planId: session.outline.id,
    target: session.outline.target,
    generationChanged: generation !== session.generation,
    stale,
    files,
    checksReportedByAgent: session.checks,
    guidance: stale
      ? 'Снимок изменился. Сверь diff, буферы редактора и актуальный код. Не перезаписывай чужие правки. При необходимости уточни план.'
      : 'Сверь несохранённые буферы. Используй инструменты редактора для правок, проверок и показа diff. Проверки сообщает агент, Cognidoc их не запускает.',
  };
}

/** Сессия ограничена одним stdio-клиентом. Здесь нет инструмента записи кода или запуска команд. */
export function registerPlanning(
  server: McpServer,
  bridge: RagBridge,
  root: string,
  usage: UsageLog,
) {
  const sessions = new Map<string, Session>();
  const pending = new Set<string>();
  function lookup(id: string) {
    const session = sessions.get(id);
    if (!session) throw new Error('План не найден в этой сессии MCP. Создайте новый план.');
    return session;
  }
  const planSchema = {
    task: z
      .string()
      .trim()
      .min(1)
      .max(48000)
      .describe('Цель изменения или уточнение к предыдущему плану'),
    parentId: z
      .string()
      .uuid()
      .optional()
      .describe('Только для явного уточнения предыдущего плана'),
  };
  server.registerTool(
    'docs_plan',
    {
      title: 'Подготовить план правок Cognidoc',
      description:
        'Платное обращение к модели RAG. Запроси один раз для сложной задачи. Возвращает план без записи кода и запуска команд. Редактируй и проверяй через редактор, сверяй docs_plan_status. Для уточнения передай parentId и новую задачу. Не отправляй секреты.',
      inputSchema: planSchema,
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    guard(
      async ({ task, parentId }: { task: string; parentId?: string }, extra: Extra) => {
        const { signal } = extra;
        const generation = await bridge.generation(signal);
        const parent = parentId ? lookup(parentId) : undefined;
        const previous = parent && (await inspect(root, parent, generation, signal));
        // Имена из истории не должны превращаться в явные цели правки при разборе задачи.
        const context = parent
          ? JSON.stringify({
              task: parent.task.slice(0, 2400),
              goal: parent.goal !== parent.task ? parent.goal.slice(0, 2000) : undefined,
              changes: previous?.files
                .filter((f) => f.state !== 'unchanged')
                .map((f) => [f.path, f.state]),
              checks: parent.checks,
              summary: parent.outline.plan.summary,
              steps: parent.outline.plan.steps,
            }).slice(0, 12000)
          : undefined;
        const request = JSON.stringify([task, parentId, context, generation]);
        const existing = [...sessions.values()].find((s) => s.key === request);
        if (existing)
          return JSON.stringify({
            ...(await inspect(root, existing, generation, signal)),
            plan: existing.outline.plan,
            reused: true,
          });
        if (pending.has(request))
          throw new Error('Этот план уже формируется. Дождитесь ответа первого вызова.');
        pending.add(request);
        try {
          let progress = 0;
          const token = extra._meta?.progressToken;
          const outline = await bridge.plan(
            task,
            generation,
            signal,
            (note) => {
              if (token !== undefined)
                void extra
                  .sendNotification({
                    method: 'notifications/progress',
                    params: { progressToken: token, progress: ++progress, message: note },
                  })
                  .catch(() => {});
            },
            context,
          );
          signal.throwIfAborted();
          const session: Session = {
            outline,
            generation,
            task,
            goal: parent?.goal ?? task,
            key: request,
            checks: [],
          };
          const status = await inspect(root, session, generation, signal);
          if (sessions.size >= 25) sessions.delete(sessions.keys().next().value!);
          sessions.set(outline.id, session);
          return JSON.stringify({ ...status, plan: outline.plan });
        } finally {
          pending.delete(request);
        }
      },
      { usage, tool: 'docs_plan' },
    ),
  );

  server.registerTool(
    'docs_plan_status',
    {
      title: 'Сверить план с рабочей папкой',
      description:
        'Без вызова модели. Сравнивает файлы на диске с исходным планом. До правки проверь конфликты, после сохранения передай результаты проверок агентом. Не передавай секреты и полные логи. Не исполняет команды.',
      inputSchema: { planId: z.string().uuid(), checks: z.array(check).max(12).optional() },
      annotations: { destructiveHint: false, openWorldHint: false },
    },
    guard(
      async ({ planId, checks }: { planId: string; checks?: Check[] }, { signal }: Extra) => {
        const session = lookup(planId);
        const generation = await bridge.generation(signal);
        const status = await inspect(root, session, generation, signal);
        if (checks) session.checks = checks;
        return JSON.stringify({ ...status, checksReportedByAgent: session.checks });
      },
      { usage, tool: 'docs_plan_status' },
    ),
  );
}
