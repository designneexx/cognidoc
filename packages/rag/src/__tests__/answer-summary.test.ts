import { describe, expect, it, vi } from 'vitest';
import type { ChatEvent } from '../chat/events';
import { runChat } from '../chat/session';
import { writeAnswerSummary } from '../chat/stages/answerSummary';
import { GAP_CLOSE, GAP_OPEN } from '../chat/stages/repair';
import { createState } from '../chat/state';
import { loadRagConfig } from '../config';
import type { CorpusPage } from '../corpus/types';
import type { CompleteParams, Llm } from '../llm';
import { buildCorpusMap } from '../retrieve/map';

const state = () =>
  createState({
    question: 'Лимит?',
    ask: 'Лимит?',
    normalised: false,
    maxSectionPages: 4,
  });
describe('summary of the final general answer', () => {
  it('uses the repaired final answer and emits a separate summary after it', async () => {
    const page: CorpusPage = {
      path: 'handler.ts',
      title: 'Handler',
      summary: 'Лимит',
      text: 'Лимит',
      brief: 'Лимит',
      raw: 'export const limit = 3;',
      rawState: 'ok',
      nodes: [],
      capabilities: [],
      kind: 'page',
    };
    const draft = `Лимит якобы 10.\n${GAP_OPEN}\nhandler.ts:1-1\n${GAP_CLOSE}`;
    const final = [
      'Лимит равен 3, согласно `handler.ts`.',
      'Это ограничение применяется к одному запросу. Поведение при превышении лимита в исследованном файле не установлено, поэтому считать его ошибкой или автоматическим повтором нельзя.',
      'Проверка других обработчиков не выполнялась. Вывод относится к показанному экспорту; для уточнения области его использования нужны вызывающие функции.',
    ].join('\n\n');
    const summaryRequest = vi.fn();
    const llm: Llm = {
      complete: vi.fn(async (params: CompleteParams) => {
        const user = params.messages.at(-1)?.content ?? '';
        if (user.includes('ЧЕРНОВИК ОТВЕТА')) return final;
        if (user.includes('ОКОНЧАТЕЛЬНЫЙ ОТВЕТ:')) {
          summaryRequest(params);
          return 'Лимит — 3; область применения пока не установлена.';
        }
        return JSON.stringify({ queries: ['лимит'], expects: 'fact', expectsLong: true });
      }),
      completeFull: vi.fn(),
      stream: vi.fn(async (_params, emit) => {
        emit(draft);
        return { text: draft, stop: 'stop' as const };
      }),
    };
    const events: ChatEvent[] = [];
    await runChat({
      question: 'Лимит?',
      source: { pages: [page], lines: () => [page.raw!], slice: () => page.raw! },
      map: buildCorpusMap([page]),
      llm,
      config: loadRagConfig(),
      emit: (event) => events.push(event),
      prepared: { paths: [page.path], rounds: 1, calls: 0, chars: 0 },
    });
    const summary = summaryRequest.mock.calls[0]?.[0] as CompleteParams;
    expect(summary.messages.at(-1)?.content).toContain(final);
    expect(summary.messages.at(-1)?.content).not.toContain('Лимит якобы 10');
    expect(summary.model).toBe(loadRagConfig().answerModel);
    const types = events.map((event) => event.type);
    expect(types.indexOf('answer-summary')).toBeGreaterThan(types.indexOf('answer-done'));
    expect(events.at(-2)).toMatchObject({
      type: 'answer-summary',
      summary: 'Лимит — 3; область применения пока не установлена.',
    });
    expect(events.at(-1)).toMatchObject({ type: 'done' });
    const answerPrompt = vi.mocked(llm.stream).mock.calls[0]?.[0].messages[0]?.content;
    expect(answerPrompt).toContain('3–7 коротких абзацев');
    expect(answerPrompt).not.toContain('💡');
    expect(events.some((event) => event.type === 'section')).toBe(false);
  });

  it('reuses a trivial final answer without an extra model call', async () => {
    const complete = vi.fn();
    const events: ChatEvent[] = [];
    await writeAnswerSummary({
      question: 'Лимит?',
      answer: 'Лимит — 3.',
      llm: { complete } as unknown as Llm,
      config: loadRagConfig(),
      state: state(),
      emit: (event) => events.push(event),
    });
    expect(complete).not.toHaveBeenCalled();
    expect(events).toEqual([{ type: 'answer-summary', summary: 'Лимит — 3.', truncated: [] }]);
  });

  it('does not summarise a truncated prefix that could omit a final caveat', async () => {
    const complete = vi.fn();
    const events: ChatEvent[] = [];
    await writeAnswerSummary({
      question: 'Лимит?',
      answer: 'Описание. '.repeat(1000) + 'Ограничение не подтверждено.',
      llm: { complete } as unknown as Llm,
      config: { ...loadRagConfig(), contextCharBudget: 1000 },
      state: state(),
      emit: (event) => events.push(event),
    });
    expect(complete).not.toHaveBeenCalled();
    expect(events).toEqual([]);
  });

  it.each([false, true])(
    'keeps the answer on summary failure, but propagates cancellation (%s)',
    async (cancel) => {
      const page: CorpusPage = {
        path: 'a.ts',
        title: 'a',
        summary: 'a',
        text: 'a',
        brief: 'a',
        raw: 'export const a = 1;',
        rawState: 'ok',
        nodes: [],
        capabilities: [],
        kind: 'page',
      };
      const final = 'Подтверждённый ответ по a.ts. '.repeat(20);
      const failure = cancel ? new DOMException('Stopped', 'AbortError') : new Error('Unavailable');
      const llm: Llm = {
        complete: vi.fn(async (params: CompleteParams) => {
          if (params.messages.at(-1)?.content.includes('ОКОНЧАТЕЛЬНЫЙ ОТВЕТ:')) throw failure;
          return JSON.stringify({ queries: ['a'], expects: 'fact', expectsLong: false });
        }),
        completeFull: vi.fn(),
        stream: vi.fn(async (_params, emit) => {
          emit(final);
          return { text: final, stop: 'stop' as const };
        }),
      };
      const events: ChatEvent[] = [];
      const work = runChat({
        question: 'Значение?',
        source: { pages: [page], lines: () => [], slice: () => '' },
        map: buildCorpusMap([page]),
        llm,
        config: loadRagConfig(),
        emit: (event) => events.push(event),
        prepared: { paths: [page.path], rounds: 1, calls: 0, chars: 0 },
      });
      if (cancel) {
        await expect(work).rejects.toMatchObject({ name: 'AbortError' });
        expect(events.some((event) => event.type === 'done')).toBe(false);
      } else {
        await work;
        expect(events.at(-1)).toMatchObject({ type: 'done' });
        expect(events.some((event) => event.type === 'error')).toBe(false);
      }
      expect(events).toContainEqual({ type: 'answer-done', text: final.trim() });
      expect(events.some((event) => event.type === 'answer-summary')).toBe(false);
    },
  );
});
