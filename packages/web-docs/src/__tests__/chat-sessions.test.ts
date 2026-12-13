import { describe, expect, it, vi } from 'vitest';
import { createChatStore } from '../ask/sessions';
import type { ChatTurn } from '../ask/turn';

function fixture() {
  const entries = new Map<string, string>();
  let counter = 0;
  const storage = {
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => {
      entries.set(key, value);
    },
  };
  const options = {
    storage: () => storage,
    id: () => `chat-${++counter}`,
    now: () => counter * 1000,
  };
  return { entries, storage, options, store: createChatStore(options) };
}

describe('сохраняемые независимые чаты', () => {
  it('создаёт несколько чатов режима, продолжает выбранный и восстанавливает историю с черновиком', () => {
    const f = fixture();
    const first = f.store.getSnapshot().activeId;
    f.store.actions.updateMessages(first, () => [{ role: 'user', content: '  Какие\n пакеты?  ' }]);
    f.store.actions.setDraft(first, 'Расскажи подробнее');
    const second = f.store.actions.create('ask');
    f.store.actions.updateMessages(second, () => [{ role: 'user', content: 'Про CLI' }]);
    f.store.actions.select(first);
    const restored = createChatStore(f.options).getSnapshot();
    expect(restored.activeId).toBe(first);
    expect(restored.chats).toHaveLength(2);
    expect(restored.chats.find((chat) => chat.id === first)).toMatchObject({
      title: 'Какие пакеты?',
      draft: 'Расскажи подробнее',
      messages: [{ content: '  Какие\n пакеты?  ' }],
    });
    expect(restored.chats.find((chat) => chat.id === second)?.messages).toEqual([
      { role: 'user', content: 'Про CLI', streaming: false },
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

  it('сохраняет частичный ответ и граф, отключая устаревшие признаки выполнения после перезагрузки', () => {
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
    const restored = createChatStore(f.options).getSnapshot().chats[0]!.messages[0]!;
    expect(restored).toMatchObject({
      content: turn.content,
      streaming: false,
      research: turn.research,
      answerGraph: turn.answerGraph,
      run: { state: 'failed' },
      process: { working: false },
      questions: { accepting: false },
    });
    expect(restored.error).toContain('Соединение прервалось');
  });

  it('сохраняет повреждённую запись отдельно и показывает проблему чтения', () => {
    const f = fixture();
    f.entries.set('cognidoc.chats.v1:default', 'broken history');
    const restored = createChatStore(f.options);
    expect(restored.getSnapshot().error).toContain('не удалось прочитать');
    expect(f.entries.get('cognidoc.chats.v1:default')).toBe('broken history');
    restored.actions.create('reasoning');
    expect(f.entries.get('cognidoc.chats.v1:default:recovery')).toBe('broken history');
    expect(restored.getSnapshot().error).toBeUndefined();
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
    const raw = JSON.stringify({
      version: 1,
      activeId: chat.id,
      chats: [{ ...chat, messages: [{ role: 'assistant', content: 'text', ...broken }] }],
    });
    f.entries.set('cognidoc.chats.v1:default', raw);
    const restored = createChatStore(f.options);
    expect(restored.getSnapshot().error).toContain('не удалось прочитать');
    expect(restored.getSnapshot().chats[0]?.messages).toEqual([]);
    expect(f.entries.get('cognidoc.chats.v1:default')).toBe(raw);
  });

  it('при переполнении хранилища сохраняет состояние в памяти и позволяет повторить запись', () => {
    const f = fixture();
    const write = vi.spyOn(f.storage, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceeded');
    });
    const id = f.store.actions.create('plan');
    expect(f.store.getSnapshot().error).toContain('Не удалось сохранить');
    expect(f.store.getSnapshot().chats.some((chat) => chat.id === id)).toBe(true);
    write.mockRestore();
    f.store.actions.retrySave();
    expect(f.store.getSnapshot().error).toBeUndefined();
    expect(createChatStore(f.options).getSnapshot().activeId).toBe(id);
  });

  it('разделяет области хранения и завершает контроллеры прежней области', () => {
    const f = fixture();
    const old = f.store.getSnapshot().activeId;
    const dispose = vi.fn();
    f.store.registerDisposer(old, dispose);
    f.store.configureScope('another-project');
    expect(dispose).toHaveBeenCalledOnce();
    expect(f.store.getSnapshot().activeId).not.toBe(old);
    f.store.configureScope('default');
    expect(f.store.getSnapshot().activeId).toBe(old);
  });
});
