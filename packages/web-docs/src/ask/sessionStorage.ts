import { isWorldResult, type World, type WorldContext } from '../world/api';
import { MODES, type Mode } from './modes';
import type { ChatTurn } from './turn';
import { readVerification } from './verification';

export type ChatSession = {
  world?: WorldContext;
  id: string;
  mode: Mode;
  title: string;
  pinned: boolean;
  createdAt: number;
  updatedAt: number;
  messages: ChatTurn[];
  draft: string;
};
export type ChatSnapshot = {
  chats: ChatSession[];
  activeId: string;
  error?: string;
  importable?: number;
  importing?: boolean;
};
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

function validUsage(usage: unknown): boolean {
  if (!record(usage)) return false;
  const count = (value: unknown) =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0;
  if (!['calls', 'pages', 'rounds', 'chars'].every((key) => count(usage[key]))) return false;
  if (!['tokenCeiling', 'elapsedMs'].every((key) => usage[key] === undefined || count(usage[key])))
    return false;
  return (
    usage.sourceChecks === undefined ||
    listOf(
      usage.sourceChecks,
      (file) =>
        fields(file, ['path', 'status']) &&
        ['current', 'stale', 'new', 'unknown', 'unavailable'].includes(String(file.status)) &&
        ['galaxyName', 'createdAt', 'modifiedAt', 'publishedAt', 'readAt'].every(
          (key) => file[key] === undefined || typeof file[key] === 'string',
        ),
    )
  );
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
  if (value.galaxies !== undefined && !strings(value.galaxies)) return false;
  if (
    value.planCoverage !== undefined &&
    (!record(value.planCoverage) ||
      typeof value.planCoverage.partial !== 'boolean' ||
      !listOf(value.planCoverage.failures, (item) => fields(item, ['galaxyName', 'error'])))
  )
    return false;
  if (
    value.plans !== undefined &&
    !listOf(value.plans, (plan) => record(plan.target) && validDetails({ plan }))
  )
    return false;
  if (
    value.planDrafts !== undefined &&
    !listOf(
      value.planDrafts,
      (planDraft) => typeof planDraft.galaxyName === 'string' && validDetails({ planDraft }),
    )
  )
    return false;
  if (value.worldResult !== undefined && !isWorldResult(value.worldResult)) return false;
  if (value.truncatedSources !== undefined && !strings(value.truncatedSources)) return false;
  if (
    record(value.plan) &&
    value.plan.target !== undefined &&
    (!record(value.plan.target) ||
      !fields(value.plan.target, ['universe', 'galaxyName', 'projectId', 'rootId']))
  )
    return false;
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
    turn.planDrafts?.some((d) => d.writing) ||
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
    ...(turn.planDrafts
      ? { planDrafts: turn.planDrafts.map((d) => ({ ...d, writing: false })) }
      : {}),
    ...(turn.planDraft ? { planDraft: { ...turn.planDraft, writing: false } } : {}),
  };
}

export function readChat(value: unknown): ChatSession {
  if (
    !record(value) ||
    typeof value.id !== 'string' ||
    !/^[a-zA-Z0-9_-]{1,128}$/.test(value.id) ||
    !MODES.includes(value.mode as Mode) ||
    typeof value.title !== 'string' ||
    value.title.length > 512 ||
    typeof value.pinned !== 'boolean' ||
    typeof value.createdAt !== 'number' ||
    !Number.isSafeInteger(value.createdAt) ||
    value.createdAt < 0 ||
    typeof value.updatedAt !== 'number' ||
    !Number.isSafeInteger(value.updatedAt) ||
    value.updatedAt < 0 ||
    typeof value.draft !== 'string' ||
    (value.world !== undefined &&
      (!record(value.world) ||
        (value.world.scope !== 'all' &&
          (!record(value.world.scope) || typeof value.world.scope.galaxyName !== 'string')) ||
        (value.world.targetGalaxy !== undefined &&
          typeof value.world.targetGalaxy !== 'string'))) ||
    !Array.isArray(value.messages) ||
    !value.messages.every(validTurn)
  )
    throw new Error('Некорректная запись разговора');
  const chat = value as ChatSession;
  return {
    ...chat,
    messages: chat.messages.map((turn) => ({
      ...turn,
      run: undefined,
      verification: turn.role === 'assistant' ? readVerification(turn.verification) : undefined,
      ...(turn.process?.usage !== undefined && !validUsage(turn.process.usage)
        ? { process: { ...turn.process, usage: undefined } }
        : {}),
    })),
  };
}

/** Сессия управления SSE остаётся на клиенте, открывшем поток. */
export function sharedChat(chat: ChatSession): ChatSession {
  return {
    ...chat,
    messages: chat.messages.map((turn) => ({
      ...turn,
      run: undefined,
      ...(turn.run?.state === 'paused' ? { streaming: true } : {}),
    })),
  };
}

export function interruptedChat(chat: ChatSession): ChatSession {
  return { ...chat, messages: chat.messages.map(restoredTurn) };
}

/** Старое пространство имён использовалось до переноса истории на сервер.
 * Оригинал остаётся в браузере. До явного действия пользователя ничего не отправляем. */
export function legacyChats(world: World | null, storage: Pick<Storage, 'getItem'>): ChatSession[] {
  const namespace = world
    ? 'world:' +
      JSON.stringify([world.universe, world.galaxies.map((item) => item.galaxyName).sort()])
    : 'default';
  const raw = storage.getItem('cognidoc.chats.v1:' + encodeURIComponent(namespace));
  if (!raw) return [];
  const value: unknown = JSON.parse(raw, (key, item) => {
    if (key === 'controlToken' || key === 'token') return undefined;
    if (!record(item)) return item;
    if ('run' in item) {
      if (record(item.run) && ['running', 'paused'].includes(String(item.run.state)))
        item.streaming = true;
      delete item.run;
    }
    if ('projectName' in item) {
      item.galaxyName ??= item.projectName;
      delete item.projectName;
    }
    if ('targetProject' in item) {
      item.targetGalaxy ??= item.targetProject;
      delete item.targetProject;
    }
    return item;
  });
  if (!record(value) || value.version !== 1 || !Array.isArray(value.chats)) return [];
  const chats: ChatSession[] = [];
  for (const rawChat of value.chats) {
    try {
      const chat = readChat(rawChat);
      if (chat.messages.length || chat.draft || chat.pinned) chats.push(interruptedChat(chat));
    } catch {
      /* Непригодная для переноса запись остаётся в старом хранилище. */
    }
  }
  return chats;
}
