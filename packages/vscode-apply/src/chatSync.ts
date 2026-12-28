import { randomUUID } from 'node:crypto';
import type { PlanTarget } from '@cognidoc/apply';
import { readVerification, type AnswerVerification } from './chatVerification';
import { isRecord } from './serverClient';

export type Scope = 'all' | { galaxyName: string };
export type World = { scope: Scope; targetGalaxy?: string };
export type SharedTurn = {
  role: 'user' | 'assistant';
  content: string;
  streaming?: boolean;
  error?: string;
  process?: {
    working: boolean;
    error: boolean;
    lines: { kind: string; note?: string; done?: boolean }[];
    usage?: Record<string, unknown>;
  };
  plan?: unknown;
  plans?: unknown[];
  galaxies?: string[];
  planCoverage?: unknown;
  sections?: { title: string; summary: string; body: string; index: number; writing: boolean }[];
  summary?: string;
  questions?: {
    items: { id: string; text: string; status: 'open' | 'resolved' }[];
    selectedIds: string[];
    revision: number;
    accepting: boolean;
  };
  verification?: AnswerVerification;
  sources?: string[];
  truncatedSources?: string[];
  worldResult?: unknown;
};
export type SharedChat = {
  id: string;
  mode: 'ask' | 'plan' | 'askShort' | 'reasoning';
  title: string;
  pinned: boolean;
  world?: World;
  createdAt: number;
  updatedAt: number;
  draft: string;
  messages: SharedTurn[];
};
export type Binding = { target?: PlanTarget; world: boolean; chats: boolean };
export class HistoryChanged extends Error {
  constructor() {
    super('Область истории RAG изменилась. Подключаюсь заново.');
  }
}
export type Row = { id: string; revision: number; chat: SharedChat | null };
export type Mode = 'wiki' | 'plan';

export function chatMode(chat: SharedChat): Mode {
  return chat.mode === 'plan' ? 'plan' : 'wiki';
}
export const live = (chat?: SharedChat | null) =>
  !!chat?.messages.at(-1)?.streaming && Date.now() - chat.updatedAt < 60_000;

function rowOf(value: unknown): Row {
  if (
    isRecord(value) &&
    typeof value.id === 'string' &&
    value.id &&
    Number.isSafeInteger(value.revision)
  ) {
    const c = value.chat;
    if (
      c === null ||
      (isRecord(c) &&
        c.id === value.id &&
        ['ask', 'askShort', 'reasoning', 'plan'].includes(String(c.mode)) &&
        typeof c.title === 'string' &&
        typeof c.pinned === 'boolean' &&
        typeof c.updatedAt === 'number' &&
        typeof c.draft === 'string' &&
        Array.isArray(c.messages) &&
        c.messages.every(
          (t) =>
            isRecord(t) &&
            ['user', 'assistant'].includes(String(t.role)) &&
            typeof t.content === 'string',
        ) &&
        (c.world === undefined ||
          (isRecord(c.world) &&
            (c.world.scope === 'all' ||
              (isRecord(c.world.scope) && typeof c.world.scope.galaxyName === 'string')))))
    ) {
      const row = value as Row;
      for (const turn of row.chat?.messages ?? []) {
        if (turn.verification !== undefined) {
          turn.verification =
            row.chat?.mode !== 'plan' && turn.role === 'assistant' && !turn.streaming
              ? readVerification(turn.verification)
              : undefined;
        }
      }
      return row;
    }
  }
  throw new Error('В RAG повреждена запись чата.');
}

export class RemoteHistory {
  readonly rows = new Map<string, Row>();
  private cursor = 0;
  constructor(
    readonly origin: string,
    readonly binding: Binding,
    readonly scopeId?: string,
    private readonly rootId?: string,
  ) {}
  private endpoint(suffix = '', revision?: number) {
    const url = new URL('/api/chats' + suffix, this.origin);
    if (this.rootId) url.searchParams.set('rootId', this.rootId);
    if (this.scopeId) url.searchParams.set('chatScope', this.scopeId);
    if (!suffix) url.searchParams.set('after', String(this.cursor));
    if (revision !== undefined) url.searchParams.set('revision', String(revision));
    return url;
  }

  private accept(item: Row) {
    if ((this.rows.get(item.id)?.revision ?? -1) >= item.revision) return;
    this.rows.set(item.id, item);
  }

  list(mode: Mode) {
    return [...this.rows.values()]
      .flatMap(({ chat }) => (chat && chatMode(chat) === mode ? [chat] : []))
      .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt);
  }

  async poll(signal: AbortSignal) {
    const res = await fetch(this.endpoint(), {
      signal,
      redirect: 'error',
    });
    if (res.status === 412) throw new HistoryChanged();
    if (!res.ok) throw new Error('Не удалось получить историю чатов RAG · ' + res.status);
    const data: unknown = await res.json();
    if (!isRecord(data) || typeof data.cursor !== 'number' || !Array.isArray(data.items))
      throw new Error('Ошибка формата истории RAG.');
    const items = data.items.map(rowOf);
    for (const item of items) this.accept(item);
    this.cursor = Math.max(this.cursor, data.cursor);
    return items.length > 0;
  }

  async save(row: Row, remove = false) {
    const { id, revision, chat } = row;
    const url = this.endpoint('/' + encodeURIComponent(id), remove ? revision : undefined);
    const res = await fetch(url, {
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
      method: remove ? 'DELETE' : 'PUT',
      ...(remove
        ? {}
        : {
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ chat, revision }),
          }),
    });
    if (res.status === 412) throw new HistoryChanged();
    if (!res.ok && res.status !== 409) throw new Error('RAG не сохранил чат · ' + res.status);
    const next = rowOf(await res.json());
    if (next.id !== id) throw new Error('RAG вернул другой чат.');
    this.accept(next);
    if (res.status === 409)
      throw new Error(
        'Чат уже изменён в другом окне или удалён. Сверьте историю, затем повторите запрос.',
      );
    return next;
  }

  async start(
    selected: Row | undefined,
    mode: Mode,
    text: string,
    scope: Scope,
    keepDraft = false,
  ) {
    if (selected && !selected.chat) throw new Error('Чат уже удалён. Создайте новый.');
    if (live(selected?.chat)) throw new Error('Дождитесь окончания ответа в другом окне.');
    const now = Date.now();
    const chat: SharedChat = selected?.chat
      ? structuredClone(selected.chat)
      : {
          id: randomUUID(),
          mode: mode === 'plan' ? 'plan' : 'ask',
          title: text.replace(/\s+/g, ' ').slice(0, 80),
          pinned: false,
          createdAt: now,
          updatedAt: now,
          draft: '',
          messages: [],
          ...(this.binding.world ? { world: { scope } } : {}),
        };
    if (!chat.messages.length) chat.title = text.replace(/\s+/g, ' ').slice(0, 80);
    if (this.binding.world) chat.world ??= { scope };
    const previous = chat.messages.at(-1);
    if (previous?.streaming) {
      previous.streaming = false;
      previous.error = 'Предыдущее соединение прервано.';
      if (previous.process) previous.process.working = false;
    }
    const turn: SharedTurn = {
      role: 'assistant',
      content: '',
      streaming: true,
      process: { lines: [], working: true, error: false },
    };
    chat.messages.push({ role: 'user', content: text }, turn);
    if (!keepDraft) chat.draft = '';
    chat.updatedAt = now;
    let revision = (await this.save({ id: chat.id, revision: selected?.revision ?? 0, chat }))
      .revision;
    // Только одна запись за раз. Черновики объединяются, финальную запись ждём всегда.
    let dirty = false,
      last = Date.now(),
      failed: unknown,
      pending: Promise<void> | undefined;
    const flush = async () => {
      chat.updatedAt = last = Date.now();
      dirty = false;
      revision = (await this.save({ id: chat.id, revision, chat })).revision;
    };
    const timer = setInterval(() => {
      if (pending || failed || (!dirty && Date.now() - last < 20000)) return;
      pending = flush()
        .catch((e) => {
          failed = e;
        })
        .finally(() => {
          pending = undefined;
        });
    }, 800);
    return {
      chat,
      turn,
      changed() {
        dirty = true;
      },
      async finish(error?: string) {
        clearInterval(timer);
        turn.streaming = false;
        if (error) turn.error = error;
        if (turn.process) {
          turn.process.working = false;
          turn.process.error = !!error;
          for (const line of turn.process.lines) line.done = true;
        }
        await pending;
        if (failed) throw failed;
        await flush();
      },
    };
  }
}
