/**
 * Клиент «Спроси Вики». Путь относительный: dev-сервер Vite проксирует /api
 * на сервис @cognidoc/rag, поэтому для браузера это тот же origin.
 */

export type ChatRole = 'user' | 'assistant';

export type ChatMessage = {
  readonly role: ChatRole;
  readonly content: string;
  /** Страницы, по которым отвечала Вики. Есть только у её реплик. */
  readonly sources?: readonly string[];
};

export type AskResult = { answer: string; sources: string[] };

const ASK_URL = '/api/plan';

/** Сервис не поднят — это отдельный случай, и подсказка нужна конкретная. */
function offlineMessage(): string {
  return (
    'Сервис «Спроси Вики» не отвечает. Поднимите его командой `npm run docs:serve` ' +
    'в корне проекта — она запускает и фронт, и сервис ответов.'
  );
}

export async function askWiki(
  question: string,
  history: readonly ChatMessage[],
): Promise<AskResult> {
  const payload = {
    task: question,
    history: history.map((message) => ({ role: message.role, content: message.content })),
  };

  let response: Response;

  try {
    response = await fetch(ASK_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  } catch {
    throw new Error(offlineMessage());
  }

  if (!response.ok) {
    const details = (await response.json().catch(() => ({}))) as { error?: string };
    throw new Error(details.error ?? `Сервис ответил ${response.status}`);
  }

  return (await response.json()) as AskResult;
}
