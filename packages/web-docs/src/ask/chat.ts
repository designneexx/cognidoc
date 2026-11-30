import type { ChatRole } from './api';

export type ChatMode = 'full' | 'short';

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

/** Шаг дерева: сущность из документации с её подписью. */
export type CallFlowNode = {
  id: string;
  /** Имя в коде: `AskWiki`, `runChat`. */
  name: string;
  /** Смысловая подпись из документации — её и показывает карточка. */
  label?: string;
  /** Вид для отрисовки: функция, тип, константа, прочее. */
  kind: 'function' | 'type' | 'constant' | 'other';
  /** Вид в терминах документации: «функция», «компонент», «константа». */
  rawKind: string;
  relPath: string;
  fromLine: number;
  toLine: number;
  /** Строка объявления: сигнатуру видно, не открывая файл. */
  declaration?: string;
  /** Описание сущности из документации для объяснения трассы. */
  description?: string;
  /** Это точка входа, с которой начали обход. */
  root: boolean;
};

/** Ребро: связь между сущностями по документации. */
export type CallFlowEdge = {
  id: string;
  source: string;
  target: string;
  /** Строка, где связь подтверждена: по ней открывается использование. */
  line: number;
  /** Использование или переход через границу: читаются на трассе по-разному. */
  kind: 'call' | 'boundary';
  /**
   * Для перехода: по какому признаку найден, с каким статусом и уверенностью.
   * Числа приходят из генерации и здесь не пересчитываются — фронт показывает
   * то, что установлено, а не своё мнение о том, насколько это надёжно.
   */
  boundary?: { basis: string; detail: string; status: string; confidence: number };
};

export type CallFlowEvent = {
  type: 'call-flow';
  nodes: CallFlowNode[];
  edges: CallFlowEdge[];
  roots: string[];
  /** Сколько связей не показано: обрыв по лимиту или неописанные сущности. */
  truncated: number;
  explanation: string;
};

export type ChatEvent =
  | { type: 'stage'; stage: ChatStage; note: string }
  | { type: 'queries'; queries: string[] }
  | { type: 'hits'; query: string; scanned: number; hits: Hit[] }
  | {
      type: 'reading';
      path: string;
      chars: number;
      truncated: boolean;
      source: { state: 'ok' | 'empty' | 'missing' | 'unreadable' | 'capped'; chars: number };
    }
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
  /** Сводка всего разбора: приходит последней, показывается первой. */
  | { type: 'answer-summary'; summary: string; truncated: string[] }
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
  mode: ChatMode = 'full',
): Promise<void> {
  let response: Response;

  try {
    response = await fetch('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question, history, mode }),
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
