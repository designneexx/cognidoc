/**
 * Клиент планировщика. Пути относительные: dev-сервер Vite проксирует /api
 * на сервис @cognidoc/rag, поэтому для браузера это тот же origin.
 *
 * Разговор живёт отдельно, в `chat.ts`: у него поток событий, а у плана —
 * один готовый объект. Объединять их значило бы тащить в тип плана поля,
 * которых у него никогда не будет.
 */

export type ChatRole = 'user' | 'assistant';

export type PlanOperation = {
  op: string;
  target: string;
  reason: string;
};

/**
 * Шаг плана: где и что менять.
 *
 * Отвечает на вопрос, которого операции не покрывают. Операция говорит
 * «вот новое содержимое файла» — её применяет инструмент. Шаг говорит
 * «в функции X, строки 40–55, добавь проверку, потому что иначе Y» —
 * его читает человек, и он остаётся полезным, даже когда операции
 * составить не удалось.
 */
export type PlanStep = {
  order: number;
  title: string;
  file: string;
  entity: string;
  place: string;
  action: string;
  why: string;
};

export type DiffLine = {
  kind: 'context' | 'removed' | 'added';
  text: string;
  oldLine?: number;
  newLine?: number;
};

export type DiffHunk = {
  header: string;
  oldStart: number;
  newStart: number;
  lines: DiffLine[];
};

/** Изменения одного файла: только правленые участки, как в обзоре MR. */
export type FileDiff = {
  path: string;
  added: boolean;
  content?: string;
  hunks: DiffHunk[];
  addedLines: number;
  removedLines: number;
  language?: string;
};

export type PlanResult = {
  id: string;
  url: string;
  summary: string;
  steps: PlanStep[];
  operations: PlanOperation[];
  diffs: FileDiff[];
  /** Чего не хватило при отборе: честная причина неполного плана. */
  missing: string[];
};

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

export async function planTask(task: string): Promise<PlanResult> {
  const result = await post('/api/plan', { task });

  if (
    !isRecord(result) ||
    typeof result.id !== 'string' ||
    typeof result.url !== 'string' ||
    typeof result.summary !== 'string' ||
    !Array.isArray(result.steps) ||
    !Array.isArray(result.operations) ||
    !Array.isArray(result.diffs) ||
    !Array.isArray(result.missing)
  ) {
    throw new Error('Сервис вернул план в неизвестном формате');
  }

  return {
    id: result.id,
    url: result.url,
    summary: result.summary,
    steps: result.steps as PlanStep[],
    operations: result.operations as PlanOperation[],
    diffs: result.diffs as FileDiff[],
    missing: result.missing as string[],
  };
}
