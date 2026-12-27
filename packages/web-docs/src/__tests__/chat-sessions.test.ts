import { afterEach, describe, expect, it, vi } from 'vitest';
import { createChatTransport, type ChatItem, type ChatTransport } from '../ask/chatSync';
import { createChatStore } from '../ask/sessions';
import { legacyChats, readChat, sharedChat } from '../ask/sessionStorage';
import type { ChatTurn } from '../ask/turn';

const chatTransport = createChatTransport('demo');
afterEach(() => vi.unstubAllGlobals());

it('восстанавливает время, оценку и даты ответа, некорректная статистика не скрывает текст', () => {
  const chat = fixture().store.getSnapshot().chats[0]!;
  const usage = {
    calls: 1,
    chars: 8,
    rounds: 1,
    pages: 1,
    tokenCeiling: 2010,
    elapsedMs: 1100,
    sourceChecks: [{ path: 'src/app.ts', status: 'current', modifiedAt: '2026-12-21T03:04:05Z' }],
  };
  const restored = (data: unknown) =>
    readChat({
      ...chat,
      messages: [
        {
          role: 'assistant',
          content: 'Текст ответа',
          process: { lines: [], working: false, error: false, usage: data },
        },
      ],
    }).messages[0]!;
  expect(restored(usage).process?.usage).toEqual(usage);
  const invalid = restored({ ...usage, sourceChecks: [null] });
  expect(invalid.content).toBe('Текст ответа');
  expect(invalid.process?.usage).toBeUndefined();
});

function fixture() {
  const entries = new Map<string, ChatItem>();
  let cursor = 0;
  let timestamp = 100;
  let sequence = 0;
  const transport: ChatTransport = {
    async load(after) {
      return { cursor, items: [...entries.values()].filter((item) => item.revision > after) };
    },
    async save(id, revision, chat) {
      const current = entries.get(id);
      if (current && current.revision !== revision) return { item: current, conflict: true };
      const item = { id, revision: ++cursor, chat: chat ? readChat(sharedChat(chat)) : null };
      entries.set(id, item);
      return { item, conflict: false };
    },
  };
  const options = { transport, id: () => 'chat-' + ++sequence, now: () => ++timestamp };
  return {
    entries,
    transport,
    options,
    store: createChatStore(options),
    advance: (ms: number) => {
      timestamp += ms;
    },
  };
}

describe('сохраняемые независимые чаты', () => {
  it('создаёт несколько чатов режима, продолжает выбранный и восстанавливает историю с черновиком', async () => {
    const f = fixture();
    const first = f.store.getSnapshot().activeId;
    f.store.actions.updateMessages(first, () => [{ role: 'user', content: '  Какие\n пакеты?  ' }]);
    f.store.actions.setDraft(first, 'Расскажи подробнее');
    const second = f.store.actions.create('ask');
    f.store.actions.updateMessages(second, () => [{ role: 'user', content: 'Про CLI' }]);
    f.store.actions.select(first);
    await f.store.flush();
    const next = createChatStore(f.options);
    await next.sync();
    const restored = next.getSnapshot();
    expect(f.store.getSnapshot().activeId).toBe(first);
    expect(restored.chats).toHaveLength(2);
    expect(restored.chats.find((chat) => chat.id === first)).toMatchObject({
      title: 'Какие пакеты?',
      draft: 'Расскажи подробнее',
      messages: [{ content: '  Какие\n пакеты?  ' }],
    });
    expect(restored.chats.find((chat) => chat.id === second)?.messages).toEqual([
      { role: 'user', content: 'Про CLI' },
    ]);
  });

  it('режимы сохраняют собственные чаты и не получают чужие сообщения', () => {
    const { store } = fixture();
    const ask = store.getSnapshot().activeId;
    const plan = store.actions.switchMode('plan');
    store.actions.updateMessages(plan, () => [{ role: 'user', content: 'Добавь метод' }]);
    expect(store.actions.switchMode('ask')).toBe(ask);
    store.actions.updateMessages(ask, () => [{ role: 'user', content: 'Как работает метод?' }]);
    expect(store.getSnapshot().chats.find((chat) => chat.id === plan)?.messages[0]?.content).toBe(
      'Добавь метод',
    );
    expect(store.actions.switchMode('plan')).toBe(plan);
  });

  it('закрепляет, удаляет и не оживляет удалённый чат запоздалым событием', () => {
    const { store } = fixture();
    const first = store.getSnapshot().activeId;
    const second = store.actions.create('ask');
    store.actions.togglePin(first);
    expect(store.getSnapshot().chats[0]).toMatchObject({ id: first, pinned: true });
    const dispose = vi.fn();
    store.registerDisposer(second, dispose);
    store.actions.remove(second);
    store.actions.updateMessages(second, () => [{ role: 'assistant', content: 'Поздний ответ' }]);
    expect(dispose).toHaveBeenCalledOnce();
    expect(store.getSnapshot()).toMatchObject({ activeId: first, chats: [{ id: first }] });
    store.actions.remove(first);
    expect(store.getSnapshot().chats).toHaveLength(1);
    expect(store.getSnapshot().chats[0]).toMatchObject({ mode: 'ask', messages: [] });
    expect(store.getSnapshot().activeId).not.toBe(first);
  });

  it('сохраняет частичный ответ и граф, отличает живой поток от потерявшего связь', async () => {
    const f = fixture();
    const turn: ChatTurn = {
      role: 'assistant',
      content: 'Уже полученный текст',
      streaming: true,
      run: { runId: 'run', controlToken: 'control', state: 'paused' },
      research: [{ round: 1, note: 'Разобран CLI', paths: ['cli.ts'] }],
      answerGraph: {
        nodes: [
          {
            id: 'cli.ts',
            path: 'cli.ts',
            order: 1,
            round: 1,
            stage: 'source',
            description: 'Точка входа CLI',
            findings: ['Разобран CLI'],
          },
        ],
        edges: [],
      },
      process: {
        lines: [{ kind: 'stage', note: 'Читаю', done: false }],
        working: true,
        error: false,
      },
      questions: { items: [], selectedIds: [], revision: 1, accepting: true },
    };
    f.store.actions.updateMessages(f.store.getSnapshot().activeId, () => [turn]);
    await f.store.flush();
    const second = createChatStore(f.options);
    await second.sync();
    expect(second.getSnapshot().chats[0]?.messages[0]?.streaming).toBe(true);
    expect(second.getSnapshot().chats[0]?.messages[0]?.run).toBeUndefined();
    f.advance(61000);
    await second.sync();
    const restored = second.getSnapshot().chats[0]!.messages[0]!;
    expect(restored).toMatchObject({
      content: turn.content,
      streaming: false,
      research: turn.research,
      answerGraph: turn.answerGraph,
      process: { working: false },
      questions: { accepting: false },
    });
    expect(restored.error).toContain('Соединение прервалось');
  });

  it('пропускает повреждённый чат и загружает остальные записи сервера', async () => {
    const f = fixture();
    const chat = f.store.getSnapshot().chats[0]!;
    const fetch = vi.fn().mockResolvedValue(
      Response.json({
        cursor: 3,
        items: [
          { id: 'bad', revision: 2, chat: { id: 'bad' } },
          { id: chat.id, revision: 3, chat },
        ],
      }),
    );
    vi.stubGlobal('fetch', fetch);
    const copy = createChatStore({ transport: chatTransport });
    await copy.sync();
    expect(copy.getSnapshot().chats).toEqual([chat]);
    expect(copy.getSnapshot().error).toContain('не удалось прочитать');
    expect(fetch).toHaveBeenCalledOnce();
  });

  it.each([
    { answerGraph: { nodes: null, edges: [] } },
    {
      answerGraph: {
        nodes: [
          {
            id: 'a',
            path: 'a',
            stage: 'source',
            description: '',
            order: 1,
            round: 1,
            findings: [null],
          },
        ],
        edges: [],
      },
    },
    { sections: [null] },
    { process: { lines: [null] } },
    { process: { lines: [{ kind: 'reading', paths: null, unavailable: [] }] } },
    { questions: { items: [null], selectedIds: [] } },
    { research: [{ note: 'note', paths: ['a'], edges: [null] }] },
    { planDraft: { summary: '', steps: [], missing: [], files: [null], edit: [], read: [] } },
  ])('отклоняет повреждённые вложенные данные без потери исходной записи: %j', (broken) => {
    const f = fixture();
    const chat = f.store.getSnapshot().chats[0]!;
    const value = { ...chat, messages: [{ role: 'assistant', content: 'text', ...broken }] };
    expect(() => readChat(value)).toThrow('Некорректная запись');
  });

  it('повторяет запись после сбоя транспорта без потери черновика', async () => {
    const f = fixture();
    vi.spyOn(f.transport, 'save').mockRejectedValueOnce(new Error('offline'));
    const id = f.store.actions.create('plan');
    await f.store.flush();
    expect(f.store.getSnapshot().error).toContain('Не удалось сохранить');
    await f.store.sync();
    expect(f.store.getSnapshot().error).toBeUndefined();
    expect(f.entries.get(id)?.chat?.mode).toBe('plan');
  });

  it('передаёт новые сообщения, закрепление и удаление в открытое окно, не дублирует SSE', async () => {
    const f = fixture();
    const store = f.store;
    const second = createChatStore(f.options);
    const id = store.getSnapshot().activeId;
    store.actions.updateMessages(id, () => [
      { role: 'assistant', content: 'Часть', streaming: true },
    ]);
    expect(await store.actions.prepare(id)).toBe(true);
    await second.sync();
    expect(second.getSnapshot().chats[0]?.messages.at(-1)?.streaming).toBe(true);
    for (let i = 0; i < 4; i++) {
      f.advance(22000);
      await store.sync();
      await second.sync();
    }
    expect(second.getSnapshot().chats[0]?.messages.at(-1)?.streaming).toBe(true);
    store.actions.updateMessages(id, () => [
      { role: 'assistant', content: 'Готово', streaming: false },
    ]);
    store.actions.finish(id);
    store.actions.togglePin(id);
    await store.flush();
    await second.sync();
    expect(second.getSnapshot().chats[0]).toMatchObject({
      pinned: true,
      messages: [{ content: 'Готово' }],
    });
    const dispose = vi.fn();
    store.registerDisposer(id, dispose);
    second.actions.remove(id);
    await second.flush();
    await store.sync();
    expect(dispose).toHaveBeenCalledOnce();
    expect(store.getSnapshot().chats.some((chat) => chat.id === id)).toBe(false);
    store.actions.setDraft(id, 'Позднее событие');
    await store.flush();
    expect(f.entries.get(id)?.chat).toBeNull();
  });

  it('не перезаписывает правки из другого окна и сохраняет локальную копию при конфликте', async () => {
    const f = fixture();
    const store = f.store;
    const second = createChatStore(f.options);
    const id = store.getSnapshot().activeId;
    store.actions.setDraft(id, 'Начало');
    await store.flush();
    await second.sync();
    store.actions.setDraft(id, 'С сервера');
    await store.flush();
    second.actions.setDraft(id, 'Локально');
    await second.flush();
    expect(second.getSnapshot().error).toContain('изменён в другом окне');
    expect(
      second
        .getSnapshot()
        .chats.map((chat) => chat.draft)
        .sort(),
    ).toEqual(['Локально', 'С сервера']);
    expect(f.entries.get(id)?.chat?.draft).toBe('С сервера');
    expect(f.entries.size).toBe(1);
  });

  it('переносит прежнюю локальную историю только по запросу, без дубликатов, токенов и изменений оригинала', async () => {
    const f = fixture();
    const world = {
      universe: 'Sample',
      galaxies: [
        { galaxyName: 'z', tags: [] },
        { galaxyName: 'a', tags: [] },
      ],
    };
    const chat = {
      ...f.store.getSnapshot().chats[0],
      id: 'legacy',
      world: { scope: { projectName: 'a' }, targetProject: 'z' },
      messages: [
        {
          role: 'assistant',
          content: 'Ответ',
          streaming: true,
          run: { runId: 'past', controlToken: 'private', state: 'running' },
        },
      ],
    };
    const raw = JSON.stringify({ version: 1, chats: [chat] });
    const key =
      'cognidoc.chats.v1:' + encodeURIComponent('world:' + JSON.stringify(['Sample', ['a', 'z']]));
    const storage = {
      getItem: vi.fn((k: string) => (k === key ? raw : null)),
      setItem: vi.fn(),
      removeItem: vi.fn(),
    };
    expect(legacyChats(null, storage)).toHaveLength(0);
    f.store.offerLegacy(legacyChats(world, storage));
    expect(f.store.getSnapshot().importable).toBe(1);
    expect(f.entries.size).toBe(0);
    await f.store.actions.importLegacy();
    expect(f.entries.get('legacy')?.chat?.world).toEqual({
      scope: { galaxyName: 'a' },
      targetGalaxy: 'z',
    });
    expect(JSON.stringify([...f.entries.values()])).not.toContain('private');
    expect(f.entries.get('legacy')?.chat?.messages[0]?.streaming).toBe(false);
    expect(f.store.getSnapshot().importable).toBe(0);
    f.store.actions.remove('legacy');
    await f.store.flush();
    const next = createChatStore(f.options);
    await next.sync();
    next.offerLegacy(legacyChats(world, storage));
    expect(next.getSnapshot().importable).toBe(0);
    expect(storage.setItem).not.toHaveBeenCalled();
    expect(storage.removeItem).not.toHaveBeenCalled();
  });

  it('при смене сервера не смешивает беседы и не запускает работу в чужой области', async () => {
    const store = createChatStore({ transport: chatTransport });
    const fetch = vi.fn().mockResolvedValue(new Response(null, { status: 412 }));
    vi.stubGlobal('fetch', fetch);
    await store.sync();
    expect(store.getSnapshot().error).toContain('не подтвердил область');
    const id = store.getSnapshot().activeId;
    store.actions.setDraft(id, 'Останется в памяти');
    await expect(store.actions.prepare(id)).rejects.toThrow('не подтвердил область');
    expect(store.getSnapshot().chats[0]?.draft).toBe('Останется в памяти');
    expect(fetch.mock.calls.every(([url]) => url.includes('chatScope=demo'))).toBe(true);
  });

  it('использует ревизии PUT/DELETE, не передаёт ключи управления и учитывает 409', async () => {
    const chat = fixture().store.getSnapshot().chats[0]!;
    chat.messages = [
      {
        role: 'assistant',
        content: 'text',
        run: { runId: 'answer', state: 'completed', controlToken: 'private' },
      },
    ];
    const { id } = chat;
    const item = { id, revision: 1, chat: sharedChat(chat) };
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(Response.json(item))
      .mockResolvedValueOnce(Response.json({ id, revision: 2, chat: null }, { status: 409 }))
      .mockResolvedValueOnce(
        Response.json({ cursor: 2, items: [{ id, revision: 2, chat: null }] }),
      );
    vi.stubGlobal('fetch', fetch);
    await chatTransport.save(id, 0, chat);
    expect(fetch.mock.calls[0]?.[0]).toBe('/api/chats/' + id + '?chatScope=demo');
    expect(fetch.mock.calls[0]?.[1].method).toBe('PUT');
    expect(fetch.mock.calls[0]?.[1].body).not.toContain('private');
    expect((await chatTransport.save(id, 1, null)).conflict).toBe(true);
    expect(fetch.mock.calls[1]?.[0]).toBe('/api/chats/' + id + '?revision=1&chatScope=demo');
    expect(fetch.mock.calls[1]?.[1].method).toBe('DELETE');
    await chatTransport.load(1);
    expect(fetch.mock.calls[2]?.[0]).toBe('/api/chats?after=1&chatScope=demo');
  });
});
