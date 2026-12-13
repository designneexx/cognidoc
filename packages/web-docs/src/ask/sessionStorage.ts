import { MODES, type Mode } from './modes';
import type { ChatTurn } from './turn';

export type ChatSession = {
  id: string;
  mode: Mode;
  title: string;
  pinned: boolean;
  createdAt: number;
  updatedAt: number;
  messages: ChatTurn[];
  draft: string;
};
export type ChatSnapshot = { chats: ChatSession[]; activeId: string; error?: string };
export type ChatStorage = Pick<Storage, 'getItem' | 'setItem'>;
const INTERRUPTED =
  'Соединение прервалось. Сохранённую часть ответа можно уточнить новым сообщением.';

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function records(value: unknown): value is Record<string, unknown>[] {
  return Array.isArray(value) && value.every(record);
}

function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function fields(value: Record<string, unknown>, keys: string[]): boolean {
  return keys.every((key) => typeof value[key] === 'string');
}

function listOf(value: unknown, check: (item: Record<string, unknown>) => boolean): boolean {
  return records(value) && value.every(check);
}

function validLine(line: Record<string, unknown>): boolean {
  if (line.kind === 'stage' || line.kind === 'shape') return typeof line.note === 'string';
  if (line.kind === 'reading')
    return (
      strings(line.paths) &&
      strings(line.unavailable) &&
      (line.files === undefined ||
        listOf(line.files, (file) => fields(file, ['path', 'status', 'content'])))
    );
  if (line.kind === 'search')
    return (
      typeof line.query === 'string' && listOf(line.hits, (hit) => fields(hit, ['path', 'kind']))
    );
  if (line.kind === 'missing')
    return listOf(
      line.items,
      (item) => typeof item.what === 'string' && strings(item.candidates) && strings(item.queries),
    );
  return false;
}

function validGraphs(value: Record<string, unknown>): boolean {
  for (const key of ['pipeline', 'callFlow', 'answerGraph']) {
    const graph = value[key];
    if (!record(graph)) continue;
    if (
      !listOf(graph.nodes, (node) => fields(node, ['id'])) ||
      !listOf(graph.edges, (edge) => fields(edge, ['source', 'target']))
    )
      return false;
    if (key === 'callFlow' && !strings(graph.roots)) return false;
    if (
      key === 'answerGraph' &&
      !listOf(
        graph.nodes,
        (node) =>
          fields(node, ['path', 'stage', 'description']) &&
          typeof node.order === 'number' &&
          typeof node.round === 'number' &&
          (node.findings === undefined || strings(node.findings)) &&
          (node.dependencies === undefined ||
            listOf(node.dependencies, (item) => fields(item, ['path', 'reason']))),
      )
    )
      return false;
  }
  return true;
}

function validDetails(value: Record<string, unknown>): boolean {
  if (value.sources !== undefined && !strings(value.sources)) return false;
  if (
    value.sections !== undefined &&
    (!records(value.sections) ||
      value.sections.some(
        (item) =>
          typeof item.title !== 'string' ||
          typeof item.body !== 'string' ||
          typeof item.summary !== 'string',
      ))
  )
    return false;
  if (
    value.research !== undefined &&
    (!records(value.research) ||
      value.research.some(
        (item) =>
          !strings(item.paths) ||
          typeof item.note !== 'string' ||
          (item.edges !== undefined &&
            !listOf(item.edges, (edge) => fields(edge, ['from', 'to', 'reason']))),
      ))
  )
    return false;
  for (const key of ['plan', 'planDraft']) {
    const plan = value[key];
    if (
      record(plan) &&
      (!listOf(plan.steps, (step) =>
        fields(step, ['title', 'file', 'entity', 'place', 'action', 'why']),
      ) ||
        !strings(plan.missing) ||
        typeof plan.summary !== 'string')
    )
      return false;
  }
  if (
    record(value.plan) &&
    (!listOf(value.plan.operations, (op) => fields(op, ['op', 'target', 'reason'])) ||
      !listOf(value.plan.diffs, (diff) => fields(diff, ['path', 'before', 'after'])) ||
      (value.plan.files !== undefined &&
        !listOf(value.plan.files, (file) => fields(file, ['path', 'status', 'content']))))
  )
    return false;
  if (
    record(value.planDraft) &&
    (!listOf(value.planDraft.files, (file) => fields(file, ['path', 'status', 'content'])) ||
      !strings(value.planDraft.edit) ||
      !strings(value.planDraft.read))
  )
    return false;
  return validGraphs(value);
}

function validTurn(value: unknown): value is ChatTurn {
  if (
    !record(value) ||
    !['user', 'assistant'].includes(String(value.role)) ||
    typeof value.content !== 'string'
  )
    return false;
  const arrays = ['research', 'sources', 'sections'];
  if (arrays.some((key) => value[key] !== undefined && !Array.isArray(value[key]))) return false;
  const objects = [
    'run',
    'process',
    'questions',
    'plan',
    'planDraft',
    'pipeline',
    'callFlow',
    'answerGraph',
  ];
  if (objects.some((key) => value[key] !== undefined && !record(value[key]))) return false;
  if (
    record(value.run) &&
    (!fields(value.run, ['runId', 'controlToken']) ||
      !['running', 'paused', 'failed', 'completed', 'cancelled'].includes(String(value.run.state)))
  )
    return false;
  if (record(value.process) && !listOf(value.process.lines, validLine)) return false;
  if (
    record(value.questions) &&
    (!listOf(value.questions.items, (item) => fields(item, ['id', 'text', 'status'])) ||
      !strings(value.questions.selectedIds))
  )
    return false;
  return validDetails(value);
}

function restoredTurn(turn: ChatTurn): ChatTurn {
  const interrupted =
    turn.streaming ||
    turn.process?.working ||
    turn.planDraft?.writing ||
    turn.run?.state === 'running' ||
    turn.run?.state === 'paused';
  return {
    ...turn,
    streaming: false,
    ...(turn.run && interrupted ? { run: { ...turn.run, state: 'failed' as const } } : {}),
    ...(interrupted ? { error: turn.error || INTERRUPTED } : {}),
    ...(turn.process
      ? {
          process: {
            ...turn.process,
            working: false,
            lines: turn.process.lines.map((line) =>
              line.kind === 'stage' ? { ...line, done: true } : line,
            ),
          },
        }
      : {}),
    ...(turn.questions ? { questions: { ...turn.questions, accepting: false } } : {}),
    ...(turn.sections
      ? { sections: turn.sections.map((section) => ({ ...section, writing: false })) }
      : {}),
    ...(turn.planDraft ? { planDraft: { ...turn.planDraft, writing: false } } : {}),
  };
}

function readChat(value: unknown): ChatSession {
  if (
    !record(value) ||
    typeof value.id !== 'string' ||
    !value.id ||
    !MODES.includes(value.mode as Mode) ||
    typeof value.title !== 'string' ||
    typeof value.pinned !== 'boolean' ||
    typeof value.createdAt !== 'number' ||
    !Number.isFinite(value.createdAt) ||
    typeof value.updatedAt !== 'number' ||
    !Number.isFinite(value.updatedAt) ||
    typeof value.draft !== 'string' ||
    !Array.isArray(value.messages) ||
    !value.messages.every(validTurn)
  )
    throw new Error('Некорректная запись разговора');
  return { ...(value as ChatSession), messages: value.messages.map(restoredTurn) };
}

/** Проверяет версию хранилища и сохраняет частичный текст после разрыва потока. */
export function decodeChats(raw: string): ChatSnapshot {
  const value: unknown = JSON.parse(raw);
  if (!record(value) || value.version !== 1 || !Array.isArray(value.chats))
    throw new Error('Неизвестная версия истории');
  const chats = value.chats.map(readChat);
  if (new Set(chats.map((chat) => chat.id)).size !== chats.length)
    throw new Error('Повторные чаты');
  const activeId = chats.find((chat) => chat.id === value.activeId)?.id ?? chats[0]?.id ?? '';
  return { chats, activeId };
}

/** Браузерное хранилище может быть недоступно, даже когда window существует. */
export function browserStorage(): ChatStorage | undefined {
  return typeof window === 'undefined' ? undefined : window.localStorage;
}
