import { describe, expect, it, vi } from 'vitest';
import type { ChatEvent } from '../chat/events';
import { withChatMetrics } from '../chat/metrics';
import { runChat } from '../chat/session';
import { GAP_CLOSE, GAP_OPEN } from '../chat/stages/repair';
import { writeSingle } from '../chat/stages/write';
import { createState } from '../chat/state';
import { verifiedAnswer } from '../chat/verifiedAnswer';
import { loadRagConfig } from '../config';
import type { CorpusPage } from '../corpus/types';
import { INCOMPLETE_RESPONSE_WARNING, type CompleteParams, type Llm } from '../llm';
import { buildCorpusMap } from '../retrieve/map';

describe('незакрытые заявки после сверки исходников', () => {
  it.each([
    ['chat', 'unknown.ts:1', 0],
    ['chat', 'handler.ts:999', 0],
    ['chat', 'неразборчивая заявка', 0],
    ['chat', 'handler.ts:1', 1],
    ['reasoning', 'unknown.ts:1', 0],
    ['reasoning', 'handler.ts:1', 1],
  ] as const)('%s, заявка %s — не более %i дочитываний', async (mode, request, attempts) => {
    const page: CorpusPage = {
      path: 'handler.ts',
      title: 'Лимит',
      summary: 'Проверка лимита',
      text: 'Лимит',
      brief: 'Лимит',
      raw: 'const limit = 3;',
      rawState: 'ok',
      nodes: [],
      capabilities: [],
      kind: 'page',
    };
    const draft = ['Известная часть ответа.', GAP_OPEN, request, GAP_CLOSE].join('\n');
    const repair = vi.fn(() => draft);
    const lines = vi.fn(() => [page.raw!]);
    const llm: Llm = {
      complete: async ({ messages }) => {
        if (messages.at(-1)!.content.includes('ЧЕРНОВИК ОТВЕТА')) return repair();
        if (messages[0]!.content.includes('методолог'))
          return JSON.stringify({
            thesis: 'Лимит',
            sections: [{ title: 'Лимит', question: 'Какой?', queries: ['лимит'] }],
          });
        return JSON.stringify({ queries: ['лимит'] });
      },
      completeFull: vi.fn(),
      stream: async (_, emit) => {
        emit(draft);
        return { text: draft, stop: 'stop' };
      },
    };
    const events: ChatEvent[] = [];
    const recheck = vi.fn(async () => false);
    await withChatMetrics((metrics) =>
      verifiedAnswer(
        { recheck },
        (_, emit) =>
          runChat({
            question: 'Какой лимит?',
            source: { pages: [page], lines, slice: () => page.raw! },
            map: buildCorpusMap([page]),
            llm,
            mode,
            config: loadRagConfig(),
            emit,
            prepared: { paths: [page.path], calls: 0, chars: 0, rounds: 1 },
          }),
        (event) => events.push(event),
        metrics,
        new AbortController().signal,
      ),
    );
    expect(recheck).toHaveBeenCalledOnce();
    expect(repair).toHaveBeenCalledTimes(attempts);
    if (request === 'handler.ts:1') expect(lines).toHaveBeenCalledTimes(attempts);
    expect(events.at(-1)).toMatchObject({ type: 'done', partial: true, sources: [page.path] });
    expect(events.some(({ type }) => type === 'answer-summary')).toBe(false);
    const final = events.find(
      (event) => event.type === 'answer-done' || event.type === 'section-done',
    );
    const text = final?.type === 'answer-done' ? final.text : final?.body;
    expect(text).toContain('Известная часть ответа.');
    expect(text).toBe('Известная часть ответа.');
    const reasons = {
      'unknown.ts:1': 'нет в текущей выборке',
      'handler.ts:999': 'выходит за пределы доступного текста',
      'неразборчивая заявка': 'Не удалось разобрать адрес',
      'handler.ts:1': 'Модель повторно запросила уже прочитанные строки. Повтор остановлен.',
    };
    expect(text).not.toContain(reasons[request]);
    expect(events.at(-1)).toMatchObject({
      type: 'done',
      verification: {
        unresolved: expect.arrayContaining([expect.stringContaining(reasons[request])]),
        refuted: [],
      },
    });
    expect(text).not.toContain(INCOMPLETE_RESPONSE_WARNING);
    expect(text).not.toContain(GAP_OPEN);
    expect(text).not.toContain(request);
  });
});

describe('исправленный одиночный ответ', () => {
  it.each(['Исходник handler.ts обрезан.', 'Недостаточно сведений о handler.ts.'])(
    'дочитывает уже исследованный файл, если ответчику достался только фрагмент: %s',
    async (draft) => {
      const raw = [
        '// вспомогательный код\n'.repeat(180),
        'export const ACTUAL_LIMIT = 37;',
        '// продолжение реализации\n'.repeat(180),
      ].join('\n');
      const page: CorpusPage = {
        path: 'handler.ts',
        title: 'Обработчик',
        summary: 'Обрабатывает запрос',
        text: 'Реализация обработчика',
        brief: 'Обработчик',
        raw,
        rawState: 'ok',
        nodes: [],
        capabilities: [],
        kind: 'page',
      };
      const final = 'В обработчике установлен лимит 37.';
      const repair = vi.fn(async (params: CompleteParams) => {
        expect(params.messages.at(-1)!.content).toContain('ACTUAL_LIMIT = 37');
        return final;
      });
      const llm: Llm = {
        complete: repair,
        completeFull: vi.fn(),
        stream: vi.fn(async (params, emit) => {
          expect(params.messages.at(-1)!.content).not.toContain('ACTUAL_LIMIT = 37');
          emit(draft);
          return { text: draft, stop: 'stop' as const };
        }),
      };
      const question = 'Объясни назначение обработчика.';
      const result = await writeSingle({
        state: createState({ question, ask: question, normalised: false, maxSectionPages: 1 }),
        pages: [page],
        source: { pages: [page], lines: () => raw.split('\n'), slice: () => raw },
        inventory: '- handler.ts',
        history: [],
        llm,
        config: {
          ...loadRagConfig({
            contextTokens: 32768,
            contextCharBudget: 60000,
            fastContextChars: 28000,
          }),
          maxUnitChars: 1200,
        },
        mode: 'chat',
        allSelected: true,
        emit: () => undefined,
      });
      expect(repair).toHaveBeenCalledOnce();
      expect(result.text).toBe(final);
    },
  );

  it('не перечитывает полный исходник из-за обрезанного описания', async () => {
    const raw = 'export const ACTUAL_LIMIT = 37;';
    const page: CorpusPage = {
      path: 'handler.ts',
      title: 'Обработчик',
      summary: 'Обрабатывает запрос',
      text: 'Подробное описание назначения обработчика. '.repeat(400),
      brief: 'Обработчик',
      raw,
      rawState: 'ok',
      nodes: [],
      capabilities: [],
      kind: 'page',
    };
    const draft = 'Недостаточно сведений о handler.ts.';
    const lines = vi.fn(() => [raw]);
    const complete = vi.fn(async () => draft);
    const llm: Llm = {
      complete,
      completeFull: vi.fn(),
      stream: vi.fn(async (params, emit) => {
        const material = params.messages.at(-1)!.content;
        expect(material).toContain(raw);
        expect(material).toContain('[описание обрезано]');
        emit(draft);
        return { text: draft, stop: 'stop' as const };
      }),
    };
    const question = 'Объясни назначение обработчика.';
    const result = await writeSingle({
      state: createState({ question, ask: question, normalised: false, maxSectionPages: 1 }),
      pages: [page],
      source: { pages: [page], lines, slice: () => raw },
      inventory: '- handler.ts',
      history: [],
      llm,
      config: { ...loadRagConfig({ contextTokens: 32768 }), maxUnitChars: 1200 },
      mode: 'chat',
      allSelected: true,
      emit: () => undefined,
    });
    expect(result.truncated).toContain(page.path);
    expect(result.text).toBe(draft);
    expect(complete).not.toHaveBeenCalled();
    expect(lines).not.toHaveBeenCalled();
  });

  it('показывает обрыв одиночного потока и не объявляет ответ полным', async () => {
    const page: CorpusPage = {
      path: 'handler.ts',
      title: 'Обработчик',
      summary: 'Проверяет запрос',
      text: 'Обработчик запроса',
      brief: 'Проверка',
      raw: 'export const limit = 3;',
      rawState: 'ok',
      nodes: [],
      capabilities: [],
      kind: 'page',
    };
    const draft = 'Частичный ответ';
    const events: ChatEvent[] = [];
    const llm: Llm = {
      complete: vi.fn(),
      completeFull: vi.fn(),
      stream: vi.fn(async (_params, emit) => {
        emit(draft);
        return { text: draft, stop: 'length' as const };
      }),
    };

    const result = await writeSingle({
      state: createState({
        question: 'Вопрос',
        ask: 'Вопрос',
        normalised: false,
        maxSectionPages: 1,
      }),
      pages: [page],
      source: { pages: [page], lines: () => [page.raw!], slice: () => page.raw! },
      inventory: '- handler.ts',
      history: [],
      llm,
      config: loadRagConfig(),
      mode: 'chat',
      allSelected: true,
      emit: (event) => events.push(event),
    });

    expect(result.incomplete).toBe(true);
    expect(result.text).toContain(draft);
    expect(result.text).toBe(draft);
    expect(result.truncated).not.toContain(INCOMPLETE_RESPONSE_WARNING);
    expect(events).not.toContainEqual({
      type: 'delta',
      text: `\n\n${INCOMPLETE_RESPONSE_WARNING}`,
    });
  });

  it('передаёт финальный текст после дочитывания, заменяющий предварительные delta', async () => {
    const page: CorpusPage = {
      path: 'handler.ts',
      title: 'Обработчик',
      summary: 'Проверяет запрос',
      text: 'Обработчик запроса',
      brief: 'Проверка',
      raw: 'export const limit = 3;',
      rawState: 'ok',
      nodes: [],
      capabilities: [],
      kind: 'page',
    };
    const draft = `Предположительно лимит 10.\n${GAP_OPEN}\nhandler.ts:1-1\n${GAP_CLOSE}`;
    const final = 'Лимит равен 3, согласно `handler.ts`.';
    const repair = vi.fn(async () => final);
    const llm: Llm = {
      complete: vi.fn(async (params: CompleteParams) => {
        if (params.messages.some((message) => message.content.includes('ЧЕРНОВИК ОТВЕТА')))
          return repair();
        return JSON.stringify({ queries: ['лимит'], expects: 'fact', expectsLong: false });
      }),
      completeFull: vi.fn(),
      stream: vi.fn(async (_params, emit) => {
        emit(draft);
        return { text: draft, stop: 'stop' as const };
      }),
    };
    const events: ChatEvent[] = [];
    await runChat({
      question: 'Какой лимит?',
      source: { pages: [page], lines: () => [page.raw!], slice: () => page.raw! },
      map: buildCorpusMap([page]),
      llm,
      config: loadRagConfig(),
      mode: 'short',
      emit: (event) => events.push(event),
      prepared: { paths: [page.path], calls: 0, chars: 0, rounds: 1 },
    });
    expect(repair).toHaveBeenCalledOnce();
    expect(events).toContainEqual({ type: 'delta', text: 'Предположительно лимит 10.\n' });
    expect(events).toContainEqual({ type: 'answer-done', text: final });
    expect(events.at(-2)).toEqual({ type: 'answer-summary', summary: final, truncated: [] });
    expect(events.at(-1)).toMatchObject({ type: 'done', sources: ['handler.ts'] });
  });
});
