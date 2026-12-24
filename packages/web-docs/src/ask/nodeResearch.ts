import { readEvents } from './sse';

export type ResearchStage = { stage: string; note: string; step: number; total: number };
export type ResearchedNode = { markdown: string; cached: boolean };
export type ResearchScope = { galaxyName?: string; generation?: string };
export type NodeRequest = ResearchScope & { nodeId: string; generatedAt: string };

/** Параметры галактики остаются в адресе мирового сервиса. Тело получает только участник. */
export function nodeResearchUrl({ galaxyName, generation }: ResearchScope, suffix = '') {
  const path = '/api/node-research' + suffix;
  if (galaxyName === undefined) return path;
  const params = new URLSearchParams({ galaxyName });
  if (generation) params.set('generation', generation);
  return path + '?' + params.toString();
}

class ResearchError extends Error {}

/** Повторное подключение подписывается на то же исследование на сервере. */
async function subscribe(
  request: NodeRequest,
  signal: AbortSignal,
  onStage: (event: ResearchStage) => void,
): Promise<ResearchedNode> {
  const response = await fetch(nodeResearchUrl(request), {
    method: 'POST',
    signal,
    headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
    body: JSON.stringify({ nodeId: request.nodeId, generatedAt: request.generatedAt }),
  });
  if (!response.ok || !response.body) {
    const details: unknown = await response.json().catch(() => undefined);
    const message =
      details &&
      typeof details === 'object' &&
      'error' in details &&
      typeof details.error === 'string'
        ? details.error
        : 'Сервис ответил с кодом ' + response.status;
    if ([502, 503, 504].includes(response.status)) throw new Error(message);
    throw new ResearchError(message);
  }
  for await (const event of readEvents(response.body)) {
    signal.throwIfAborted();
    if (event.type === 'error')
      throw new ResearchError(
        typeof event.message === 'string' ? event.message : 'Не удалось исследовать узел.',
      );
    if (event.type === 'done') {
      if (
        event.nodeId !== request.nodeId ||
        typeof event.markdown !== 'string' ||
        !event.markdown.trim()
      )
        throw new ResearchError('Сервис не вернул документ выбранного узла.');
      return { markdown: event.markdown, cached: event.cached === true };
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
      onStage({ note: event.note, stage: event.stage, step: event.step, total: event.total });
    }
  }
  throw new Error('Поток закрылся до получения документа.');
}

function delay(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    const finish = () => {
      signal.removeEventListener('abort', finish);
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal.addEventListener('abort', finish, { once: true });
  });
}

export async function researchNode(
  request: NodeRequest,
  signal: AbortSignal,
  onStage: (event: ResearchStage) => void,
  onReconnect: () => void,
): Promise<ResearchedNode> {
  for (let retry = 0; ; retry++) {
    signal.throwIfAborted();
    try {
      return await subscribe(request, signal, onStage);
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof ResearchError) throw error;
      if (retry >= 3) throw new ResearchError('Связь с сервисом потеряна. Повторите подключение.');
      onReconnect();
      await delay(600 * 2 ** retry, signal);
    }
  }
}

/** После переподключения сервер может повторить уже показанные события. */
export function appendStage(history: ResearchStage[], event: ResearchStage): ResearchStage[] {
  if (
    history.some(
      (item) => item.stage === event.stage && item.note === event.note && item.step === event.step,
    )
  )
    return history;
  return [...history, event];
}
