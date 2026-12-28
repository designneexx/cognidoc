import { readChat, sharedChat, type ChatSession } from './sessionStorage';

export type ChatItem = { id: string; revision: number; chat: ChatSession | null };
export type ChatTransport = {
  load: (
    after: number,
    signal?: AbortSignal,
  ) => Promise<{ cursor: number; items: ChatItem[]; invalid?: boolean }>;
  save: (
    id: string,
    revision: number,
    chat: ChatSession | null,
    closing?: boolean,
    signal?: AbortSignal,
  ) => Promise<{ item: ChatItem; conflict: boolean }>;
};

function itemOf(input: unknown): ChatItem {
  const value = input as ChatItem;
  if (
    !value ||
    !Number.isSafeInteger(value.revision) ||
    value.revision < 0 ||
    (value.revision === 0 && value.chat !== null) ||
    typeof value.id !== 'string' ||
    !value.id ||
    (value.chat !== null && value.id !== value.chat?.id)
  )
    throw new Error('Некорректная версия разговора.');
  return {
    id: value.id,
    revision: value.revision,
    chat: value.chat === null ? null : readChat(value.chat),
  };
}

export class HistoryMismatch extends Error {
  constructor() {
    super('Сервер не подтвердил область истории чатов. Проверьте подключение и обновите страницу.');
  }
}
export function createChatTransport(scope: string | undefined): ChatTransport {
  async function request(path: string, options: RequestInit) {
    if (!scope) throw new HistoryMismatch();
    const controller = new AbortController();
    const stop = () => controller.abort();
    const signal = options.signal;
    signal?.throwIfAborted();
    signal?.addEventListener('abort', stop, { once: true });
    const timer = setTimeout(stop, 12000);
    try {
      const query = (path.includes('?') ? '&' : '?') + 'chatScope=' + encodeURIComponent(scope);
      const response = await fetch('/api/chats' + path + query, {
        redirect: 'error',
        ...options,
        signal: controller.signal,
        cache: 'no-store',
      });
      if (response.status === 412) throw new HistoryMismatch();
      if (!response.ok && response.status !== 409)
        throw new Error('Ошибка синхронизации диалогов (' + response.status + ').');
      return { conflict: response.status === 409, data: await response.json() };
    } finally {
      signal?.removeEventListener('abort', stop);
      clearTimeout(timer);
    }
  }

  return {
    async load(after, signal) {
      const { data } = await request('?after=' + after, { signal });
      if (
        !data ||
        !Number.isSafeInteger(data.cursor) ||
        data.cursor < 0 ||
        !Array.isArray(data.items)
      )
        throw new Error('Некорректный ответ истории чатов.');
      const items: ChatItem[] = [];
      let invalid = false;
      for (const row of data.items) {
        try {
          items.push(itemOf(row));
        } catch {
          invalid = true;
        }
      }
      return { cursor: data.cursor, items, invalid };
    },
    async save(id, revision, chat, closing, signal) {
      const path = '/' + encodeURIComponent(id);
      const body = chat ? JSON.stringify({ revision, chat: sharedChat(chat) }) : undefined;
      const { data, conflict } = await request(chat ? path : path + '?revision=' + revision, {
        signal,
        method: chat ? 'PUT' : 'DELETE',
        body,
        ...(body ? { headers: { 'Content-Type': 'application/json' } } : {}),
        keepalive: !!closing && (!body || new Blob([body]).size < 60000),
      });
      const item = itemOf(data);
      if (
        item.id !== id ||
        (!conflict && (item.revision <= revision || (item.chat === null) !== (chat === null)))
      )
        throw new Error('Сервер не подтвердил запись разговора.');
      return { item, conflict };
    },
  };
}
