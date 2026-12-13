import { useSyncExternalStore } from 'react';
import { type Mode } from './modes';
import {
  browserStorage,
  decodeChats,
  type ChatSession,
  type ChatSnapshot,
  type ChatStorage,
} from './sessionStorage';
import type { ChatTurn } from './turn';

export type { ChatSession, ChatSnapshot } from './sessionStorage';
const STORAGE_PREFIX = 'cognidoc.chats.v1:';
const SAVE_ERROR =
  'Не удалось сохранить чаты в браузере. История остаётся открытой; освободите место и повторите сохранение.';
const LOAD_ERROR =
  'Сохранённую историю не удалось прочитать. Исходная запись сохранена для восстановления.';

function sorted(chats: ChatSession[]): ChatSession[] {
  return [...chats].sort(
    (a, b) =>
      Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt || a.id.localeCompare(b.id),
  );
}

/** Изолированное хранилище: все изменения адресованы id, запоздалый поток не создаёт удалённый чат. */
export function createChatStore(
  options: {
    storage?: () => ChatStorage | undefined;
    scope?: string;
    id?: () => string;
    now?: () => number;
    debounceMs?: number;
  } = {},
) {
  const listeners = new Set<() => void>();
  const disposers = new Map<string, () => void>();
  const getStorage = options.storage ?? browserStorage;
  const now = options.now ?? Date.now;
  const id =
    options.id ??
    (() => globalThis.crypto?.randomUUID?.() ?? `${now()}-${Math.random().toString(36).slice(2)}`);
  let key = STORAGE_PREFIX + encodeURIComponent(options.scope ?? 'default');
  let recovery: string | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let snapshot: ChatSnapshot = read();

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
  function read(): ChatSnapshot {
    let error: string | undefined;
    try {
      const raw = getStorage()?.getItem(key);
      if (raw) {
        try {
          const restored = decodeChats(raw);
          if (restored.chats.length) return { ...restored, chats: sorted(restored.chats) };
        } catch {
          recovery = raw;
          error = LOAD_ERROR;
        }
      }
    } catch {
      error = 'Хранилище браузера недоступно. Чаты сохраняются только до закрытия страницы.';
    }
    const chat = fresh('ask');
    return { chats: [chat], activeId: chat.id, ...(error ? { error } : {}) };
  }
  function notify(): void {
    listeners.forEach((listener) => listener());
  }
  function flush(): void {
    if (timer) clearTimeout(timer);
    timer = undefined;
    try {
      const storage = getStorage();
      if (!storage) return;
      if (recovery !== undefined) {
        storage.setItem(`${key}:recovery`, recovery);
        recovery = undefined;
      }
      storage.setItem(
        key,
        JSON.stringify({ version: 1, chats: snapshot.chats, activeId: snapshot.activeId }),
      );
      if (snapshot.error) {
        snapshot = { ...snapshot, error: undefined };
        notify();
      }
    } catch {
      snapshot = { ...snapshot, error: SAVE_ERROR };
      notify();
    }
  }
  function publish(chats: ChatSession[], activeId = snapshot.activeId, delayed = false): void {
    snapshot = { ...snapshot, chats: sorted(chats), activeId };
    notify();
    if (!delayed || !options.debounceMs) {
      flush();
      return;
    }
    if (!timer) timer = setTimeout(flush, options.debounceMs);
  }
  function change(
    chatId: string,
    update: (chat: ChatSession) => ChatSession,
    delayed = false,
  ): void {
    if (!snapshot.chats.some((chat) => chat.id === chatId)) return;
    publish(
      snapshot.chats.map((chat) => (chat.id === chatId ? update(chat) : chat)),
      snapshot.activeId,
      delayed,
    );
  }
  const actions = {
    create(mode: Mode): string {
      const chat = fresh(mode);
      publish([...snapshot.chats, chat], chat.id);
      return chat.id;
    },
    select(chatId: string): void {
      if (snapshot.activeId !== chatId && snapshot.chats.some((chat) => chat.id === chatId))
        publish(snapshot.chats, chatId);
    },
    remove(chatId: string): void {
      const chat = snapshot.chats.find((item) => item.id === chatId);
      if (!chat) return;
      disposers.get(chatId)?.();
      disposers.delete(chatId);
      const remaining = snapshot.chats.filter((item) => item.id !== chatId);
      let activeId = snapshot.activeId;
      if (activeId === chatId)
        activeId = remaining.find((item) => item.mode === chat.mode)?.id ?? remaining[0]?.id ?? '';
      if (!remaining.length) {
        const replacement = fresh(chat.mode);
        remaining.push(replacement);
        activeId = replacement.id;
      }
      publish(remaining, activeId);
    },
    togglePin(chatId: string): void {
      change(chatId, (chat) => ({ ...chat, pinned: !chat.pinned }));
    },
    updateMessages(chatId: string, update: (messages: ChatTurn[]) => ChatTurn[]): void {
      change(
        chatId,
        (chat) => {
          const messages = update(chat.messages);
          const title =
            messages
              .find((message) => message.role === 'user')
              ?.content.trim()
              .replace(/\s+/g, ' ')
              .slice(0, 80) || 'Новый чат';
          return { ...chat, messages, title, updatedAt: now() };
        },
        true,
      );
    },
    setDraft(chatId: string, draft: string): void {
      change(chatId, (chat) => ({ ...chat, draft }), true);
    },
    switchMode(mode: Mode): string {
      const chat = [...snapshot.chats]
        .filter((item) => item.mode === mode)
        .sort((a, b) => b.updatedAt - a.updatedAt)[0];
      if (!chat) return actions.create(mode);
      actions.select(chat.id);
      return chat.id;
    },
    retrySave: flush,
  };
  return {
    actions,
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    flush,
    configureScope(scope: string): void {
      const next = STORAGE_PREFIX + encodeURIComponent(scope);
      if (next === key) return;
      flush();
      disposers.forEach((dispose) => dispose());
      disposers.clear();
      key = next;
      recovery = undefined;
      snapshot = read();
      notify();
    },
    registerDisposer(chatId: string, dispose: () => void): () => void {
      disposers.set(chatId, dispose);
      return () => {
        if (disposers.get(chatId) === dispose) disposers.delete(chatId);
      };
    },
  };
}

const store = createChatStore({ debounceMs: 500 });
export const chatActions = store.actions;
export const configureChatScope = store.configureScope;
export const registerChatDisposer = store.registerDisposer;
export const getChats = store.getSnapshot;
if (typeof window !== 'undefined') window.addEventListener('pagehide', store.flush);

/** Общий снимок разговоров для сайдбара и контроллеров потоков. */
export function useChats(): ChatSnapshot {
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
}
