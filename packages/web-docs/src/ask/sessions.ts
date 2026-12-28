import { useSyncExternalStore } from 'react';
import type { World, WorldContext } from '../world/api';
import {
  createChatTransport,
  HistoryMismatch,
  type ChatTransport,
  type ChatItem,
} from './chatSync';
import { type Mode } from './modes';
import {
  interruptedChat,
  legacyChats,
  type ChatSession,
  type ChatSnapshot,
} from './sessionStorage';
import type { ChatTurn } from './turn';

export type { ChatSession, ChatSnapshot } from './sessionStorage';
const SAVE_ERROR =
  'Не удалось сохранить чат на сервере. Изменения остались в этом окне, повторим при восстановлении связи.';
const LOAD_ERROR = 'Не удалось получить историю чатов. Повторяем подключение.';
const INVALID = 'Часть истории не удалось прочитать. Некорректные записи остались на сервере.';
const POLL_MS = 1800;
const MAX_POLL_MS = 30_000;

function sorted(chats: ChatSession[]): ChatSession[] {
  return [...chats].sort(
    (a, b) =>
      Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt || a.id.localeCompare(b.id),
  );
}

/** Сервер определяет область истории. Активный разговор выбирается в каждом окне отдельно. */
export function createChatStore(
  options: {
    transport?: ChatTransport;
    id?: () => string;
    now?: () => number;
    debounceMs?: number;
  } = {},
) {
  const listeners = new Set<() => void>();
  const disposers = new Map<string, () => void>();
  let transport = options.transport;
  const now = options.now ?? Date.now;
  const id =
    options.id ??
    (() => globalThis.crypto?.randomUUID?.() ?? `${now()}-${Math.random().toString(36).slice(2)}`);
  const legacy = new Map<string, ChatSession>();
  let importing = false;
  const revisions = new Map<string, number>();
  const dirty = new Set<string>();
  const running = new Set<string>();
  const saving = new Map<string, Promise<void>>();
  const failed = new Set<string>();
  let cursor = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let connection: AbortSignal | undefined;
  let pollTimer: ReturnType<typeof setTimeout> | undefined;
  let pollDelay = POLL_MS;
  let syncing: Promise<void> | undefined;
  let warning: string | undefined;
  let offline = false;
  let invalid = false;
  let mismatch: string | undefined;

  function fresh(mode: Mode): ChatSession {
    const timestamp = now();
    return {
      id: id(),
      mode,
      title: 'Новый чат',
      pinned: false,
      createdAt: timestamp,
      updatedAt: timestamp,
      messages: [],
      draft: '',
    };
  }
  const first = fresh('ask');
  let placeholder: string | undefined = first.id;
  let snapshot: ChatSnapshot = { chats: [first], activeId: first.id };
  function publish(chats = snapshot.chats, activeId = snapshot.activeId) {
    const error =
      mismatch ||
      warning ||
      (failed.size ? SAVE_ERROR : offline ? LOAD_ERROR : invalid ? INVALID : undefined);
    const importable = legacy.size;
    if (
      importable === snapshot.importable &&
      importing === snapshot.importing &&
      chats === snapshot.chats &&
      activeId === snapshot.activeId &&
      error === snapshot.error
    )
      return;
    snapshot = {
      chats: chats === snapshot.chats ? chats : sorted(chats),
      activeId,
      error,
      importable,
      importing,
    };
    listeners.forEach((listener) => listener());
  }
  function current(chatId: string) {
    return snapshot.chats.find((chat) => chat.id === chatId);
  }
  function dispose(chatId: string) {
    running.delete(chatId);
    disposers.get(chatId)?.();
    disposers.delete(chatId);
  }
  function remove(chatId: string) {
    const chat = current(chatId);
    if (!chat) return;
    dispose(chatId);
    const remaining = snapshot.chats.filter((item) => item.id !== chatId);
    if (!remaining.length) {
      const replacement = fresh(chat.mode);
      placeholder = replacement.id;
      remaining.push(replacement);
    }
    publish(
      remaining,
      chatId === snapshot.activeId
        ? (remaining.find((c) => c.mode === chat.mode) ?? remaining[0]!).id
        : snapshot.activeId,
    );
  }
  function accept({ id: chatId, revision, chat }: ChatItem, conflict = false) {
    legacy.delete(chatId);
    const local = current(chatId);
    revisions.set(chatId, revision);
    if (conflict) {
      dirty.delete(chatId);
      failed.delete(chatId);
      if (chat && running.has(chatId)) disposers.get(chatId)?.();
      running.delete(chatId);
      warning = chat
        ? 'Чат изменён в другом окне. Загружена версия с сервера.'
        : 'Чат удалён в другом окне.';
      if (
        local &&
        chat &&
        (local.draft !== chat.draft ||
          JSON.stringify(local.messages) !== JSON.stringify(chat.messages))
      ) {
        const copy = { ...interruptedChat(local), id: id(), title: 'Копия · ' + local.title };
        warning += ' Локальная копия останется в этом окне до перезагрузки.';
        publish([...snapshot.chats, copy]);
      }
    }
    if (!chat) {
      remove(chatId);
      publish();
      return;
    }
    const replace = placeholder && !dirty.has(placeholder) && !revisions.has(placeholder);
    const entries = snapshot.chats.filter(
      (item) => item.id !== chatId && !(replace && item.id === placeholder),
    );
    publish(
      [...entries, chat],
      replace && snapshot.activeId === placeholder ? chatId : snapshot.activeId,
    );
    if (replace) placeholder = undefined;
  }

  // У каждой беседы своя очередь. Пока запрос в пути, новые токены обновляют
  // текущий снимок, а следующая отправка опирается на подтверждённую ревизию.
  async function write(chatId: string, closing: boolean) {
    // При закрытии страницы допускаем последнюю отправку с keepalive.
    const signal = closing ? undefined : connection;
    while (transport && !signal?.aborted && dirty.delete(chatId)) {
      const chat = current(chatId) ?? null;
      const revision = revisions.get(chatId) ?? 0;
      if (!chat && !revision && !failed.has(chatId)) continue;
      try {
        const { item, conflict } = await transport.save(chatId, revision, chat, closing, signal);
        signal?.throwIfAborted();
        failed.delete(chatId);
        if (conflict) {
          if (item.chat === null && !current(chatId)) revisions.set(chatId, item.revision);
          else accept(item, true);
        } else revisions.set(chatId, item.revision);
      } catch (error) {
        dirty.add(chatId);
        if (signal?.aborted) return;
        if (error instanceof HistoryMismatch) mismatch = error.message;
        failed.add(chatId);
        publish();
        return;
      }
    }
    publish();
  }
  function save(chatId: string, closing = false, retry = false) {
    const pending = saving.get(chatId);
    if (pending) return pending;
    if (!closing && (offline || mismatch || (failed.has(chatId) && !retry))) return;
    const promise = write(chatId, closing).finally(() => saving.delete(chatId));
    saving.set(chatId, promise);
    return promise;
  }
  async function flush(closing = false, retry = false) {
    if (timer) clearTimeout(timer);
    timer = undefined;
    await Promise.all(
      [...new Set([...dirty, ...saving.keys()])].map((chatId) => save(chatId, closing, retry)),
    );
  }
  function schedule(chatId: string, delayed = false) {
    if (chatId === placeholder) placeholder = undefined;
    if (!transport) return;
    dirty.add(chatId);
    if (connection?.aborted || offline || mismatch || failed.has(chatId)) return;
    if (!delayed || !options.debounceMs) void save(chatId);
    else if (!timer) timer = setTimeout(() => void flush(), options.debounceMs);
  }
  function change(chatId: string, update: (chat: ChatSession) => ChatSession, delayed = false) {
    const existing = current(chatId);
    if (!existing) return;
    const next = update(existing);
    if (next === existing) return;
    publish(snapshot.chats.map((chat) => (chat.id === chatId ? next : chat)));
    schedule(chatId, delayed);
  }

  function tick() {
    for (const chat of snapshot.chats) {
      const age = now() - chat.updatedAt;
      if (running.has(chat.id)) {
        if (age > 20000) change(chat.id, (value) => ({ ...value, updatedAt: now() }));
      } else if (chat.messages.at(-1)?.streaming && age > 60000) {
        // Только представление. Поток мог задержаться, серверный снимок не правим.
        publish(snapshot.chats.map((item) => (item.id === chat.id ? interruptedChat(chat) : item)));
      }
    }
  }
  async function syncOnce(signal?: AbortSignal) {
    if (!transport || signal?.aborted) return;
    tick();
    // При недоступном API один GET проверяет связь для всех накопленных изменений.
    const recovering = offline || failed.size > 0 || !!mismatch;
    if (!recovering) await flush();
    if (signal?.aborted) return;
    try {
      const data = await transport.load(cursor, signal);
      if (signal?.aborted) return;
      offline = false;
      mismatch = undefined;
      invalid ||= !!data.invalid;
      let deferred = false;
      for (const row of data.items) {
        if (row.revision <= (revisions.get(row.id) ?? 0)) continue;
        // Свой PUT может оказаться виден читателю раньше HTTP-подтверждения.
        if (dirty.has(row.id) || saving.has(row.id)) {
          deferred = true;
          continue;
        }
        accept(row, running.has(row.id));
      }
      if (!deferred) cursor = Math.max(cursor, data.cursor);
      if (recovering) await flush(false, true);
      if (signal?.aborted) return;
    } catch (error) {
      if (signal?.aborted) return;
      if (error instanceof HistoryMismatch) mismatch = error.message;
      offline = true;
    }
    tick();
    publish();
  }
  // Кнопка повтора и таймер используют один запрос. Отсчёт до следующей
  // попытки начинается только после получения ответа и обработки очереди.
  function sync(signal = connection): Promise<void> {
    if (syncing) return syncing;
    clearTimeout(pollTimer);
    const pending = syncOnce(signal).finally(() => {
      if (syncing !== pending) return;
      syncing = undefined;
      if (!connection || connection.aborted) return;
      pollDelay = offline || failed.size ? Math.min(MAX_POLL_MS, pollDelay * 2) : POLL_MS;
      pollTimer = setTimeout(() => void sync(), pollDelay);
    });
    syncing = pending;
    return pending;
  }
  function startPolling(signal: AbortSignal) {
    if (signal.aborted) return;
    connection = signal;
    pollDelay = POLL_MS;
    signal.addEventListener(
      'abort',
      () => {
        if (connection !== signal) return;
        clearTimeout(pollTimer);
        clearTimeout(timer);
        timer = undefined;
        syncing = undefined;
      },
      { once: true },
    );
    return sync();
  }
  function offerLegacy(chats: ChatSession[]) {
    for (const chat of chats) {
      if (!revisions.has(chat.id) && !current(chat.id)) legacy.set(chat.id, chat);
    }
    publish();
  }
  const actions = {
    async importLegacy() {
      if (importing || !transport) return;
      warning = undefined;
      importing = true;
      publish();
      try {
        for (const [chatId, chat] of legacy) {
          // Revision 0 не позволяет заменить одноимённый чат или вернуть удалённый.
          const { item } = await transport.save(chatId, 0, chat, false, connection);
          if (item.revision > (revisions.get(chatId) ?? 0)) accept(item);
          legacy.delete(chatId);
        }
      } catch {
        warning = 'Часть прежних чатов не перенесена. Можно повторить перенос.';
      } finally {
        importing = false;
        publish();
      }
    },
    create(mode: Mode, world?: WorldContext): string {
      const chat = { ...fresh(mode), ...(world ? { world } : {}) };
      publish([...snapshot.chats, chat], chat.id);
      schedule(chat.id, true);
      return chat.id;
    },
    select(chatId: string) {
      if (current(chatId)) publish(snapshot.chats, chatId);
    },
    remove(chatId: string) {
      if (!current(chatId)) return;
      remove(chatId);
      schedule(chatId);
    },
    togglePin(chatId: string) {
      change(chatId, (chat) => ({ ...chat, pinned: !chat.pinned }));
    },
    updateMessages(chatId: string, update: (messages: ChatTurn[]) => ChatTurn[]) {
      change(
        chatId,
        (chat) => {
          const messages = update(chat.messages);
          const title =
            messages
              .find((item) => item.role === 'user')
              ?.content.trim()
              .replace(/\s+/g, ' ')
              .slice(0, 80) || 'Новый чат';
          return { ...chat, messages, title, updatedAt: now() };
        },
        true,
      );
    },
    setDraft(chatId: string, draft: string) {
      change(chatId, (chat) => ({ ...chat, draft }), true);
    },
    setWorld(chatId: string, world: WorldContext) {
      change(chatId, (chat) => (chat.messages.length ? chat : { ...chat, world }), true);
    },
    switchMode(mode: Mode): string {
      const chat = snapshot.chats
        .filter((item) => item.mode === mode)
        .sort((a, b) => b.updatedAt - a.updatedAt)[0];
      if (!chat) return actions.create(mode);
      actions.select(chat.id);
      return chat.id;
    },
    async prepare(chatId: string) {
      running.add(chatId);
      await save(chatId);
      if (mismatch) throw new Error(mismatch);
      return running.has(chatId) && !!current(chatId);
    },
    finish(chatId: string) {
      if (running.delete(chatId)) void save(chatId);
    },
    retrySave() {
      warning = undefined;
      void sync();
    },
  };
  return {
    actions,
    useServer(scope: string | undefined) {
      transport = createChatTransport(scope);
    },
    offerLegacy,
    startPolling,
    flush,
    sync,
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    registerDisposer(chatId: string, dispose: () => void) {
      disposers.set(chatId, dispose);
      return () => {
        if (disposers.get(chatId) === dispose) disposers.delete(chatId);
      };
    },
  };
}

const store = createChatStore({ debounceMs: 500 });
export const chatActions = store.actions;
export const registerChatDisposer = store.registerDisposer;
export const getChats = store.getSnapshot;

export async function connectChats(
  signal: AbortSignal,
  world: World | null | undefined,
  scope: string | undefined,
) {
  if (signal.aborted) return;
  store.useServer(scope);
  const close = () => void store.flush(true);
  window.addEventListener('pagehide', close);
  signal.addEventListener('abort', () => window.removeEventListener('pagehide', close), {
    once: true,
  });
  await store.startPolling(signal);
  if (!signal.aborted && world !== undefined && scope) {
    try {
      store.offerLegacy(legacyChats(world, window.localStorage));
    } catch {
      /* Старое хранилище может быть отключено. */
    }
  }
}

export function useChats(): ChatSnapshot {
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
}
