/**
 * Клиент «Спроси Вики». Пути относительные: dev-сервер Vite проксирует /api
 * на сервис @cognidoc/rag, поэтому для браузера это тот же origin.
 */

export type ChatRole = 'user' | 'assistant';

export type PlanOperation = {
  op: string;
  target: string;
  reason: string;
};

export type PlanResult = {
  id: string;
  url: string;
  summary: string;
  operations: PlanOperation[];
};

export type ChatMessage = {
  readonly role: ChatRole;
  readonly content: string;
  /** Страницы, по которым отвечала Вики. Есть только у её реплик. */
  readonly sources?: readonly string[];
  /** Результат планировщика, если реплика содержит план. */
  readonly plan?: PlanResult;
};

export type AskResult = { answer: string; sources: string[] };

/** Сервис не поднят — это отдельный случай, и подсказка нужна конкретная. */
function offlineMessage(): string {
  return (
    'Сервис «Спроси Вики» не отвечает. Поднимите его командой `npm run docs:serve` ' +
    'в корне проекта — она запускает и фронт, и сервис ответов.'
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function post(url: string, payload: unknown): Promise<unknown> {
  let response: Response;

  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  } catch {
    throw new Error(offlineMessage());
  }

  if (!response.ok) {
    const details: unknown = await response.json().catch(() => ({}));
    const message =
      isRecord(details) && typeof details.error === 'string'
        ? details.error
        : `Сервис ответил ${response.status}`;
    throw new Error(message);
  }

  return response.json();
}

export async function askWiki(
  question: string,
  history: readonly ChatMessage[],
): Promise<AskResult> {
  const result = await post('/api/ask', {
    question,
    history: history.map((message) => ({ role: message.role, content: message.content })),
  });

  if (
    !isRecord(result) ||
    typeof result.answer !== 'string' ||
    !Array.isArray(result.sources) ||
    !result.sources.every((source: unknown) => typeof source === 'string')
  ) {
    throw new Error('Сервис вернул ответ Вики в неизвестном формате');
  }

  return { answer: result.answer, sources: result.sources as string[] };
}

export async function planTask(task: string): Promise<PlanResult> {
  const result = await post('/api/plan', { task });

  if (
    !isRecord(result) ||
    typeof result.id !== 'string' ||
    typeof result.url !== 'string' ||
    typeof result.summary !== 'string' ||
    !Array.isArray(result.operations) ||
    !result.operations.every(
      (operation: unknown) =>
        isRecord(operation) &&
        typeof operation.op === 'string' &&
        typeof operation.target === 'string' &&
        typeof operation.reason === 'string',
    )
  ) {
    throw new Error('Сервис вернул план в неизвестном формате');
  }

  return {
    id: result.id,
    url: result.url,
    summary: result.summary,
    operations: result.operations as PlanOperation[],
  };
}
