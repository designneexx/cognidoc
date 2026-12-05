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
  /**
   * Фрагмент кода, который нужно поставить на месте.
   *
   * Главное, что видит человек, когда операцию применить нельзя: по нему
   * правку делают руками. Без него шаг «добавь проверку» на крупном файле
   * бесполезен — а крупный файл в контекст целиком и не попадает.
   */
  code?: string;
};

/**
 * Правка одного файла: пара «было / стало».
 *
 * Сравнение считает фронт, а не сервер. Серверу для этого пришлось бы
 * держать разбор diff-формата, подсветку и нумерацию строк — всё, что нужно
 * только показу. Здесь же достаточно двух текстов, а всё остальное умеет
 * `@git-diff-view`.
 */
export type FileDiff = {
  path: string;
  /** Текущий текст файла. Пустая строка — файл создаётся. */
  before: string;
  /** Предлагаемый текст. */
  after: string;
  /** Файл новый: сравнивать не с чем, но показать его всё равно надо. */
  added: boolean;
  /** Язык подсветки, определённый по расширению на сервере. */
  language?: string;
};

/**
 * Состояние файла в плане правки.
 *
 * Два факта не смешиваются: что модель увидела и разрешено ли менять. Файл
 * для чтения прочитан, но не изменяем; цель правки может быть передана
 * частями. `status` — слово для показа, `content` — подробность рядом с ним.
 */
export type FileStatus = 'read' | 'partial' | 'edit' | 'missing' | 'create';

/**
 * Что модель увидела по файлу.
 *
 * `chunks` — все фрагменты переданы отдельными запросами, то есть файл
 * прочитан целиком. `partial` — показана только часть, остального модель
 * не увидит. Смешивать их нельзя: первое — нормальная работа с крупным
 * файлом, второе — ограничение, о котором надо сказать честно.
 */
export type FileContent = 'full' | 'chunks' | 'partial' | 'missing' | 'new';

export type FileReport = {
  path: string;
  status: FileStatus;
  content: FileContent;
  editable: boolean;
  source?: 'ok' | 'empty' | 'missing' | 'unreadable' | 'capped';
  chars?: number;
};

export type PlanResult = {
  id: string;
  url: string;
  summary: string;
  report: string;
  steps: PlanStep[];
  operations: PlanOperation[];
  diffs: FileDiff[];
  /** Чего не хватило при отборе: честная причина неполного плана. */
  missing: string[];
  /** Состояние файлов: прочитаны полностью, частями, недоступны, новые. */
  files?: FileReport[];
};

/**
 * События планировщика.
 *
 * Составление плана длится десятки секунд, и готовый ответ в конце — это
 * десятки секунд пустого экрана. Шаг приходит, как только модель его
 * дописала, поэтому читатель начинает читать план раньше, чем тот готов.
 */
export type PlanEvent =
  | { type: 'stage'; stage: 'select' | 'write' | 'diff'; note: string }
  | { type: 'selection'; edit: string[]; read: string[]; missing: string[]; create?: string[] }
  | {
      type: 'reading';
      path: string;
      chars: number;
      truncated: boolean;
      /** Слово для показа и подробность: старое поле `truncated` остаётся. */
      status?: FileStatus;
      content?: FileContent;
      editable?: boolean;
      source?: { state: string; chars: number };
    }
  | { type: 'summary'; text: string }
  | { type: 'step'; step: PlanStep }
  | { type: 'done'; id: string; url: string; plan: Omit<PlanResult, 'id' | 'url'> }
  | { type: 'error'; message: string };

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

/** Событие приходит из сети: доверять его форме нельзя, проверяем на границе. */
function toPlanEvent(raw: string): PlanEvent | undefined {
  let parsed: unknown;

  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }

  if (!isRecord(parsed) || typeof parsed.type !== 'string') return undefined;

  return parsed as PlanEvent;
}

/** Разбирает буфер потока на события, оставляя недописанный остаток. */
function drain(buffer: string): { events: PlanEvent[]; rest: string } {
  const events: PlanEvent[] = [];
  const blocks = buffer.split('\n\n');
  const rest = blocks.pop() ?? '';

  for (const block of blocks) {
    for (const line of block.split('\n')) {
      if (!line.startsWith('data:')) continue;

      const event = toPlanEvent(line.slice(5).trim());
      if (event) events.push(event);
    }
  }

  return { events, rest };
}

/**
 * План правки потоком.
 *
 * EventSource не подходит: он умеет только GET, а задача — тело запроса.
 * Поэтому тот же приём, что у разговора: fetch, читатель тела, разбор
 * блоков `data:`.
 */
export async function planTask(
  task: string,
  onEvent: (event: PlanEvent) => void,
  signal?: AbortSignal,
): Promise<void> {
  let response: Response;

  try {
    response = await fetch('/api/plan', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ task }),
      ...(signal ? { signal } : {}),
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') return;
    throw new Error(offlineMessage());
  }

  if (!response.ok || !response.body) {
    const details: unknown = await response.json().catch(() => ({}));
    const message =
      isRecord(details) && typeof details.error === 'string'
        ? details.error
        : `Сервис ответил ${response.status}`;
    throw new Error(message);
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;

    buffer += decoder.decode(value, { stream: true });
    const { events, rest } = drain(buffer);
    buffer = rest;

    for (const event of events) onEvent(event);
  }

  // Последний блок мог прийти без завершающей пустой строки.
  for (const event of drain(`${buffer}\n\n`).events) onEvent(event);
}
