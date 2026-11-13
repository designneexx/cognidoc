import type { ChatRole } from './api';

/**
 * Клиент разговора.
 *
 * Одно соединение на вопрос, один поток событий. Прежде их было два: готовый
 * ответ и разбор, — и клиент должен был заранее знать, какой понадобится.
 * Теперь форма ответа определяется по ходу дела на сервере, а фронт одинаково
 * рисует и то и другое: видит, что ищут, чего не хватило, и дописывает текст
 * по мере написания.
 *
 * EventSource не подходит: он умеет только GET, а вопрос — большое тело.
 */

export type ChatStage = 'understand' | 'plan' | 'search' | 'gate' | 'shape' | 'write' | 'sections';

export type Hit = { path: string; score: number; kind: 'overview' | 'category' | 'page' };

export type MissingItem = { what: string; candidates: string[]; queries: string[] };

export type ChatUsage = { calls: number; chars: number; pages: number; rounds: number };

/** Шаг пайплайна: только исполняемое, типы и константы сюда не попадают. */
export type PipelineNode = {
  id: string;
  label: string;
  kind: string;
  relPath: string;
  fromLine: number;
  toLine: number;
  description: string;
  /** 0 — самые самодостаточные; дальше по возрастанию зависимости. */
  layer: number;
};

export type PipelineEdge = { id: string; source: string; target: string };

/** Шаг исполнения: функция, обработчик события или переход через HTTP. */
export type CallFlowNode = {
  id: string;
  /** Имя в коде: `onSubmit`, `runChat`, `POST /api/chat`. */
  name: string;
  kind: 'function' | 'http' | 'unresolved';
  relPath: string;
  fromLine: number;
  toLine: number;
};

/** Ребро вызова: вид обязателен, иначе импорт не отличить от исполнения. */
export type CallFlowEdge = {
  id: string;
  source: string;
  target: string;
  kind: 'calls' | 'method-call' | 'event-handler' | 'http-request' | 'http-route';
  /** Строка вызова: по ней открывается место в исходнике. */
  line: number;
};

export type CallFlowEvent = {
  type: 'call-flow';
  nodes: CallFlowNode[];
  edges: CallFlowEdge[];
  roots: string[];
  /** Сколько вызовов не удалось разрешить: показать честно, а не молча. */
  unresolved: number;
};

export type ChatEvent =
  | { type: 'stage'; stage: ChatStage; note: string }
  | { type: 'queries'; queries: string[] }
  | { type: 'hits'; query: string; scanned: number; hits: Hit[] }
  | { type: 'reading'; path: string; chars: number; truncated: boolean }
  | { type: 'missing'; round: number; items: MissingItem[] }
  | {
      type: 'shape';
      kind: 'single' | 'sections';
      why: string;
      thesis?: string;
      sections?: { title: string; question: string }[];
    }
  | { type: 'section'; index: number; title: string; phase: 'start' | 'end' }
  /** Суть раздела: приходит раньше тела, чтобы карточка была не пустой. */
  | { type: 'section-summary'; index: number; summary: string }
  /** Раздел целиком: суть и тело отдельно, как их разделил сервер. */
  | { type: 'section-done'; index: number; title: string; summary: string; body: string }
  /** Граф пайплайна: порядок работы частей, построен кодом, а не моделью. */
  | { type: 'pipeline'; nodes: PipelineNode[]; edges: PipelineEdge[] }
  /** Дерево вызовов: порядок исполнения от точки входа до сервера. */
  | CallFlowEvent
  | { type: 'delta'; text: string; section?: number }
  | { type: 'done'; sources: string[]; truncated: string[]; usage: ChatUsage }
  | { type: 'error'; message: string };

export type AskRequestMessage = { role: ChatRole; content: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Сервис не поднят — отдельный случай, и подсказка нужна конкретная. */
function offlineMessage(): string {
  return (
    'Сервис «Спроси Вики» не отвечает. Поднимите его командой `npm run docs:serve` ' +
    'в корне проекта — она запускает и фронт, и сервис ответов.'
  );
}

/** Событие приходит из сети: доверять его форме нельзя, проверяем на границе. */
function toEvent(raw: string): ChatEvent | undefined {
  let parsed: unknown;

  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }

  if (!isRecord(parsed) || typeof parsed.type !== 'string') return undefined;

  return parsed as ChatEvent;
}

/** Разбирает буфер потока на события, оставляя недописанный остаток. */
function drain(buffer: string): { events: ChatEvent[]; rest: string } {
  const events: ChatEvent[] = [];
  const blocks = buffer.split('\n\n');
  const rest = blocks.pop() ?? '';

  for (const block of blocks) {
    for (const line of block.split('\n')) {
      if (!line.startsWith('data:')) continue;

      const event = toEvent(line.slice(5).trim());
      if (event) events.push(event);
    }
  }

  return { events, rest };
}

export async function runChat(
  question: string,
  history: readonly AskRequestMessage[],
  onEvent: (event: ChatEvent) => void,
  signal?: AbortSignal,
): Promise<void> {
  let response: Response;

  try {
    response = await fetch('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question, history }),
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
