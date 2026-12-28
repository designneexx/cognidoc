import type { ChatRole } from './api';
import { readEvents } from './sse';
import type { AnswerVerification, ContinuationRead } from './verification';

export type ChatMode = 'chat' | 'reasoning' | 'full' | 'short';
export type ResearchQuestions = {
  items: { id: string; text: string; status: 'open' | 'resolved' }[];
  selectedIds: string[];
  revision: number;
  accepting: boolean;
};
export type RunState = 'running' | 'paused' | 'cancelled' | 'completed' | 'failed';
export type RunCredentials = { runId: string; controlToken: string };
export type RunAction = 'pause' | 'resume' | 'stop';
export type FeedbackRating = 'good' | 'bad';
export type ResearchFinding = {
  kind?: 'source' | 'finding';
  round: number;
  note: string;
  paths: string[];
  edges?: { from: string; to: string; reason: string }[];
};

export type ResearchFile = {
  path: string;
  codeLines?: number;
  round: number;
  stage: 'source' | 'documentation' | 'cache';
  description: string;
  descriptionKind?: 'pending' | 'metadata' | 'analysis' | 'research';
  edges: { from: string; to: string; reason: string }[];
};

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

export type SourceCheck = {
  path: string;
  galaxyName?: string;
  createdAt?: string;
  modifiedAt?: string;
  readAt?: string;
  publishedAt?: string;
  status: 'current' | 'stale' | 'new' | 'unknown' | 'unavailable';
  changedDuring?: boolean;
  reread?: boolean;
};

export type ChatUsage = {
  calls: number;
  chars: number;
  pages: number;
  rounds: number;
  elapsedMs?: number;
  tokenCeiling?: number;
  estimated?: boolean;
  sourceChecks?: SourceCheck[];
  unstable?: boolean;
};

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
  | import('../world/api').WorldEvent
  | ({ type: 'run' } & RunCredentials)
  | { type: 'run-state'; state: RunState }
  | ({ type: 'research-file' } & ResearchFile)
  | ({ type: 'research' } & ResearchFinding)
  | ({ type: 'research-questions' } & ResearchQuestions)
  | { type: 'stage'; stage: ChatStage; note: string; verification?: boolean }
  | { type: 'queries'; queries: string[] }
  | { type: 'hits'; query: string; scanned: number; hits: Hit[] }
  | {
      type: 'reading';
      path: string;
      chars: number;
      truncated: boolean;
      source: {
        state: 'ok' | 'empty' | 'missing' | 'unreadable' | 'capped';
        chars: number;
        codeLines?: number;
      };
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
  | { type: 'answer-reset' }
  /** Итог автора после дочитывания. Отчёт Критика приходит отдельно в done. */
  | { type: 'answer-done'; text: string }
  | {
      type: 'done';
      sources: string[];
      truncated: string[];
      usage: ChatUsage;
      verification?: AnswerVerification;
    }
  | { type: 'error'; message: string };

export type AskRequestMessage = { role: ChatRole; content: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Сервис не поднят — отдельный случай, и подсказка нужна конкретная. */
function offlineMessage(): string {
  return (
    'Сервис «Спроси Вики» не отвечает. Поднимите его командой `npm run docs:serve` ' +
    'в корне галактики — она запускает и фронт, и сервис ответов.'
  );
}

export async function runChat(
  question: string,
  history: readonly AskRequestMessage[],
  onEvent: (event: ChatEvent) => void,
  signal?: AbortSignal,
  mode: ChatMode = 'chat',
  parent?: RunCredentials,
  scope?: import('../world/api').Scope,
  continuationRead?: ContinuationRead[],
): Promise<void> {
  let response: Response;

  try {
    response = await fetch('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        question,
        history,
        mode,
        ...(scope ? { scope } : {}),
        ...(continuationRead?.length && { continuationRead }),
        ...(parent ? { parentRunId: parent.runId, parentToken: parent.controlToken } : {}),
      }),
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

  for await (const event of readEvents(response.body)) onEvent(event as ChatEvent);
}

async function postRun(
  run: RunCredentials,
  endpoint: string,
  value: object,
): Promise<Record<string, unknown>> {
  const response = await fetch(`/api/chat/${encodeURIComponent(run.runId)}/${endpoint}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...value, token: run.controlToken }),
  });
  const body: unknown = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(
      isRecord(body) && typeof body.error === 'string'
        ? body.error
        : `Сервис ответил ${response.status}`,
    );
  }
  return isRecord(body) ? body : {};
}

/** Пауза сохраняет SSE; только подтверждённая остановка закрывает чтение. */
export async function controlRun(
  run: RunCredentials,
  action: RunAction,
  controller?: AbortController,
): Promise<RunState | undefined> {
  const result = await postRun(run, 'control', { action });
  const states: RunState[] = ['running', 'paused', 'cancelled', 'completed', 'failed'];
  const state = states.includes(result.state as RunState) ? (result.state as RunState) : undefined;
  // Ответ мог завершиться раньше stop: дочитываем его done и источники.
  if (action === 'stop' && state === 'cancelled') controller?.abort();
  return state;
}

export async function rateRun(run: RunCredentials, rating: FeedbackRating): Promise<void> {
  await postRun(run, 'feedback', { rating });
}

export async function focusRun(
  run: RunCredentials,
  selectedIds: string[],
  note: string,
): Promise<number> {
  const response = await postRun(run, 'focus', { selectedIds, note });
  if (typeof response.revision !== 'number') throw new Error('Сервис не подтвердил уточнение');
  return response.revision;
}
