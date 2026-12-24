import type { DeepNodeEvent, DeepNodePlan } from '@cognidoc/contracts';
import { nodeResearchUrl, type NodeRequest, type ResearchScope } from './nodeResearch';
import { readEvents } from './sse';

export type DeepNodeRequest = NodeRequest & { version: string; selected: string[]; runId: string };
export type DeepStage = Extract<DeepNodeEvent, { type: 'stage' }>;
type Result = Extract<DeepNodeEvent, { type: 'done' | 'stopped' | 'partial' }>;

async function post(
  path: '' | '/plan' | '/stop',
  body: object,
  signal: AbortSignal,
  scope: ResearchScope,
) {
  signal.throwIfAborted();
  const response = await fetch(nodeResearchUrl(scope, '/deep' + path), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: path ? 'application/json' : 'text/event-stream',
    },
    signal,
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    const details = await response.json().catch(() => null);
    throw new Error(
      typeof details?.error === 'string'
        ? details.error
        : 'Сервис ответил с кодом ' + response.status,
    );
  }
  return response;
}

export async function planDeepNode(
  target: NodeRequest,
  signal: AbortSignal,
): Promise<DeepNodePlan> {
  const { nodeId, generatedAt } = target;
  const response = await post('/plan', { nodeId, generatedAt }, signal, target);
  const plan: DeepNodePlan = await response.json();
  signal.throwIfAborted();
  if (
    plan?.root?.id !== target.nodeId ||
    !plan.version ||
    !Array.isArray(plan.nodes) ||
    !Array.isArray(plan.links) ||
    !Array.isArray(plan.limitations)
  )
    throw new Error('Не удалось получить граф выбранного узла.');
  return plan;
}

/** Запуск подтверждён пользователем один раз. При обрыве новый запуск не создаём. */
export async function runDeepNode(
  request: DeepNodeRequest,
  signal: AbortSignal,
  onStage: (stage: DeepStage) => void,
): Promise<Result> {
  const { nodeId, generatedAt, version, selected, runId } = request;
  const response = await post(
    '',
    { nodeId, generatedAt, version, selected, runId },
    signal,
    request,
  );
  if (!response.body) throw new Error('Ответ сервиса не содержит данных.');
  for await (const event of readEvents(response.body)) {
    signal.throwIfAborted();
    if (event.type === 'error')
      throw new Error(
        typeof event.message === 'string' ? event.message : 'Не удалось выполнить глубокий разбор.',
      );
    if (event.type === 'done' || event.type === 'stopped' || event.type === 'partial') {
      if (
        event.nodeId !== request.nodeId ||
        typeof event.markdown !== 'string' ||
        (event.type === 'done' && !event.markdown.trim()) ||
        typeof event.tokens !== 'number' ||
        event.tokens < 0
      )
        throw new Error('Сервис не вернул результат для выбранного узла.');
      return {
        type: event.type,
        markdown: event.markdown,
        nodeId: request.nodeId,
        cached: event.type === 'done' && event.cached === true,
        tokens: event.tokens,
      };
    }
    if (
      event.type === 'stage' &&
      typeof event.note === 'string' &&
      typeof event.stage === 'string' &&
      typeof event.step === 'number' &&
      typeof event.total === 'number' &&
      event.step >= 0 &&
      event.total > 0
    ) {
      onStage({
        type: 'stage',
        note: event.note,
        stage: event.stage,
        step: event.step,
        total: event.total,
        tokens: typeof event.tokens === 'number' ? event.tokens : undefined,
      });
    }
  }
  throw new Error('Связь прервалась до завершения глубокого разбора.');
}

/** Даже при поздней остановке итогом остаётся последнее событие самого запуска. */
export async function stopDeepNode(
  runId: string,
  signal: AbortSignal,
  scope: ResearchScope = {},
): Promise<void> {
  const response = await post('/stop', { runId }, signal, scope);
  const state = await response.json();
  if (typeof state?.stopped !== 'boolean') throw new Error('Сервис не подтвердил остановку.');
}
