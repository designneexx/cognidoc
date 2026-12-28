import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createResearchControl } from '../chat/control';
import type { ChatEvent } from '../chat/events';
import type { DocIndex } from '../index-store';
import { createMemoryResearchStore, type ResearchRun } from '../index-store/research-store';
import type { Llm } from '../llm';
import type { QuestionGuidance } from '../research/questions';
import { createWiki } from '../wiki';

const mocks = vi.hoisted(() => ({ explore: vi.fn(), factory: vi.fn(), answer: vi.fn() }));
vi.mock('../research/explore', () => ({ createExplorer: mocks.factory }));
vi.mock('../chat/session', () => ({ runChat: mocks.answer }));
const prepared = {
  source: { pages: [], lines: () => [], slice: () => '' },
  paths: ['a.ts'],
  calls: 2,
  chars: 100,
  rounds: 2,
};
const run = (id: string, question: string, parentRunId?: string): ResearchRun => ({
  id,
  token: 'token',
  question,
  state: 'completed',
  answer: 'ответ',
  trace: [],
  createdAt: '',
  updatedAt: '',
  parentRunId,
});
beforeEach(() => {
  vi.clearAllMocks();
  mocks.factory.mockReturnValue(mocks.explore);
  mocks.explore.mockResolvedValue(prepared);
});
async function fixture(searchMode?: 'lexical' | 'semantic') {
  const index = {
    ...(searchMode ? { config: { searchMode } } : {}),
    documentation: vi.fn(async () => undefined),
    generation: vi.fn(async () => undefined),
    searcher: { search: vi.fn(), invalidate: vi.fn() },
  } as unknown as DocIndex;
  const research = createMemoryResearchStore();
  const wiki = await createWiki('.', { index, research, coreSettings: {}, llm: {} as Llm });
  return { wiki, research };
}
describe('Wiki adaptive integration', () => {
  it.each([
    ['lexical', true],
    ['semantic', false],
    [undefined, false],
  ] as const)(
    'enables assisted discovery only for lexical index mode (%s)',
    async (mode, expected) => {
      const { wiki } = await fixture(mode);
      await wiki.chat('Как приостановить исследование?', vi.fn());
      expect(mocks.factory).toHaveBeenCalledWith(
        expect.objectContaining({ assistedSearch: expected }),
      );
    },
  );
  it('передаёт выбранные пункты и уточнение в окончательный ответ, закрывая редактирование', async () => {
    const { wiki } = await fixture();
    let guidance!: QuestionGuidance;
    mocks.explore.mockImplementation(async (params: { guidance: QuestionGuidance }) => {
      guidance = params.guidance;
      guidance.initialize(['Первая тема', 'Вторая тема'], 'Вопрос');
      guidance.focus(['q2'], 'Покажи команду запуска');
      return prepared;
    });
    mocks.answer.mockImplementation(async () => {
      expect(guidance.snapshot().accepting).toBe(false);
    });
    await wiki.chat('Объясни обе темы', vi.fn(), { mode: 'chat' });
    expect(mocks.answer).toHaveBeenCalledWith(
      expect.objectContaining({
        question: expect.stringContaining('ТЕКУЩИЙ ВЫБОР ПОЛЬЗОВАТЕЛЯ'),
        mode: 'chat',
      }),
    );
    expect(mocks.answer.mock.calls[0]?.[0].question).toContain('Покажи команду запуска');
  });
  it('starts selected research with an empty initial documentation, preserving answer events and sources', async () => {
    const { wiki } = await fixture();
    mocks.answer.mockImplementation(async ({ emit }) => {
      emit({ type: 'delta', text: 'Подтверждённый ответ' });
      emit({
        type: 'done',
        sources: ['a.ts'],
        truncated: [],
        usage: { calls: 1, chars: 1, pages: 1, rounds: 1 },
      });
    });
    const events: ChatEvent[] = [];
    await wiki.chat('Что делает a?', (event) => events.push(event));
    expect(mocks.explore).toHaveBeenCalledOnce();
    expect(mocks.answer).toHaveBeenCalledWith(
      expect.objectContaining({ prepared, source: prepared.source }),
    );
    expect(events).toContainEqual(expect.objectContaining({ type: 'done', sources: ['a.ts'] }));
  });
  it('resolves multiple refinements against the root question before selecting files', async () => {
    const { wiki, research } = await fixture();
    await research.saveRun(run('root', 'Как пакеты взаимодействуют?'));
    const parent = run('child', 'Расскажи подробнее про core', 'root');
    await research.saveRun(parent);
    await wiki.chat('Где вызывается инженер?', vi.fn(), { parent });
    const question = mocks.explore.mock.calls[0]?.[0].question as string;
    expect(question).toContain('Как пакеты взаимодействуют?');
    expect(question).toContain('Расскажи подробнее про core');
    expect(question).toContain('Где вызывается инженер?');
    expect(question).toContain(
      'ПРЕДЫДУЩИЙ ОТВЕТ (контекст уточнения, не проверенные факты):\nответ',
    );
  });
  it.each(['refuted', 'claims', 'citations'])(
    'не подмешивает спорный ответ из родителя и копии в истории (%s)',
    async (issue) => {
      const { wiki } = await fixture();
      const parent = run('child', 'Как устроен запуск?');
      parent.answer = 'Недостоверный ответ с ошибочными адресами';
      parent.trace = [
        {
          type: 'done',
          verification: {
            confirmed: [{ claim: 'Точка входа определена' }],
            refuted: issue === 'refuted' ? [{ claim: 'Неверный тезис' }] : [],
            details: issue === 'refuted' ? {} : { [issue]: ['Спорный тезис'] },
          },
        },
      ];
      const continuationRead = [{ path: 'a.ts', fromLine: 17, toLine: 20 }];
      await wiki.chat('Проверь ещё раз', vi.fn(), {
        parent,
        history: [{ role: 'assistant', content: 'Недостоверный ответ' }],
        continuationRead,
      });
      const request = mocks.explore.mock.calls[0]![0];
      expect(request.continuationRead).toEqual(continuationRead);
      expect(request.question).toContain('Точка входа определена');
      expect(request.question).not.toContain('Недостоверный ответ');
      const answer = mocks.answer.mock.calls[0]![0];
      expect(answer.topic).toBe('Проверь ещё раз');
      expect(answer.question).toContain('Точка входа определена');
      expect(answer.question).not.toContain('Недостоверный ответ');
      expect(answer.history).toBeUndefined();
      expect(parent.answer).toContain('Недостоверный ответ');
    },
  );
  it('keeps conversational references available to the file selector', async () => {
    const { wiki } = await fixture();
    await wiki.chat('А кто это вызывает?', vi.fn(), {
      history: [{ role: 'user', content: 'Как работает runChat?' }],
    });
    expect(mocks.explore.mock.calls[0]?.[0].question).toContain('runChat');
  });
  it('RAG_HISTORY_TURNS=0 исключает историю из задания исследователя и ответчика', async () => {
    vi.stubEnv('RAG_HISTORY_TURNS', '0');
    try {
      const { wiki } = await fixture();
      const question = 'Где выполняется проверка?';
      await wiki.chat(question, vi.fn(), {
        history: [{ role: 'user', content: 'НЕ ВКЛЮЧАТЬ' }],
      });
      expect(mocks.explore.mock.calls[0]?.[0].question).toBe(question);
      expect(mocks.answer.mock.calls[0]?.[0].question).toBe(question);
      expect(mocks.answer.mock.calls[0]?.[0].history).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it('does not start any preparation or answer after cancellation', async () => {
    const { wiki } = await fixture();
    const control = createResearchControl();
    control.stop();
    await expect(wiki.chat('question', vi.fn(), { control })).rejects.toThrow();
    expect(mocks.explore).not.toHaveBeenCalled();
    expect(mocks.answer).not.toHaveBeenCalled();
  });
  it('exposes independently saved file documentation through the existing API', async () => {
    const { wiki, research } = await fixture();
    await research.putFile({
      key: { path: 'a.ts', fileFingerprint: 'a', configFingerprint: 'c', contextFingerprint: '' },
      documentation: { page: { relPath: 'a.ts', nodes: [{ name: 'a' }] }, level: 'analysis' },
      dependencies: {},
      rulesVersion: '1',
    });
    const doc = await wiki.documentation();
    expect(JSON.parse(doc!.content).pages['a.ts'].nodes[0].name).toBe('a');
  });
});
