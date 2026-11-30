import { describe, expect, it } from 'vitest';
import type { ChatEvent } from '../chat/events';
import { writeOverview, type WrittenSection } from '../chat/stages/summary';
import { createState } from '../chat/state';
import type { RagConfig } from '../config';
import type { CompleteParams, Llm } from '../llm';

/**
 * Сводка проверяется по тому, ради чего она существует: она стоит перед
 * разделами и говорит обо всех сразу. Поэтому главное в тестах — что в запрос
 * попал каждый раздел и что вопрос читателя не подменён первым разделом.
 */

function section(index: number, title: string, body: string): WrittenSection {
  return { index, title, question: `вопрос ${title}`, summary: `суть ${title}`, body, paths: [] };
}

function config(overrides: Record<string, unknown> = {}): RagConfig {
  return { contextCharBudget: 20_000, deepQuestionChars: 12_000, ...overrides } as RagConfig;
}

function llmOf(sink: string[]): Llm {
  const answer = async (params: CompleteParams): Promise<string> => {
    sink.push(params.messages.map((message) => message.content).join('\n'));

    return 'сводка';
  };

  return {
    complete: answer,
    completeFull: async (params) => ({ text: await answer(params), stop: 'stop' }),
    stream: async (params) => ({ text: await answer(params), stop: 'stop' }),
  };
}

function state() {
  return createState({
    question: 'вопрос',
    ask: 'вопрос',
    normalised: false,
    maxSectionPages: 3,
  });
}

describe('сводка разбора', () => {
  it('передаёт каждый раздел, а не только первый', async () => {
    const sent: string[] = [];

    await writeOverview({
      question: 'как устроен запуск',
      ask: 'как устроен запуск',
      thesis: 'тезис',
      sections: [section(0, 'Первый', 'тело первого'), section(1, 'Второй', 'тело второго')],
      llm: llmOf(sent),
      config: config(),
      state: state(),
      emit: () => undefined,
    });

    expect(sent[0]).toContain('все, 2');
    expect(sent[0]).toContain('## Первый');
    expect(sent[0]).toContain('## Второй');
    expect(sent[0]).toContain('тело второго');
  });

  it('делит бюджет между разделами, но не выбрасывает ни один', async () => {
    /**
     * Длинный раздел обрезается — иначе он один занял бы весь материал, —
     * но его заголовок и короткие соседи остаются: сводка обязана быть по
     * всему ответу, а не по тому, что больше.
     */
    const sent: string[] = [];

    await writeOverview({
      question: 'вопрос',
      ask: 'вопрос',
      thesis: '',
      sections: [section(0, 'Огромный', 'а'.repeat(50_000)), section(1, 'Малый', 'короткое тело')],
      llm: llmOf(sent),
      config: config(),
      state: state(),
      emit: () => undefined,
    });

    expect(sent[0]).toContain('## Огромный');
    expect(sent[0]).toContain('## Малый');
    expect(sent[0]).toContain('короткое тело');
    expect(sent[0]).toContain('обрезано');
  });

  it('берёт исходный вопрос целиком, пока он влезает', async () => {
    const sent: string[] = [];

    await writeOverview({
      question: 'развёрнутый вопрос читателя',
      ask: 'сжатый вариант',
      thesis: '',
      sections: [section(0, 'Первый', 'тело')],
      llm: llmOf(sent),
      config: config({ deepQuestionChars: 1000 }),
      state: state(),
      emit: () => undefined,
    });

    expect(sent[0]).toContain('развёрнутый вопрос читателя');
    expect(sent[0]).not.toContain('сжатый вариант');
  });

  it('для огромного вопроса берёт сжатие с требованиями, а не обрезку', async () => {
    const sent: string[] = [];

    await writeOverview({
      question: 'очень длинный запрос '.repeat(100),
      ask: 'требование 1; требование 2; требование 3',
      thesis: '',
      sections: [section(0, 'Первый', 'тело')],
      llm: llmOf(sent),
      config: config({ deepQuestionChars: 100 }),
      state: state(),
      emit: () => undefined,
    });

    expect(sent[0]).toContain('требование 3');
    expect(sent[0]).not.toContain('очень длинный запрос '.repeat(20));
  });

  it('отдаёт событие сводки и сообщает, что было обрезано', async () => {
    const events: ChatEvent[] = [];

    await writeOverview({
      question: 'вопрос',
      ask: 'вопрос',
      thesis: '',
      sections: [section(0, 'Длинный', 'б'.repeat(40_000))],
      llm: llmOf([]),
      config: config({ contextCharBudget: 1_000 }),
      state: state(),
      emit: (event) => events.push(event),
    });

    const summary = events.find((event) => event.type === 'answer-summary');

    expect(summary).toMatchObject({ summary: 'сводка', truncated: ['Длинный'] });
  });

  it('без разделов ничего не пишет', async () => {
    const sent: string[] = [];
    const events: ChatEvent[] = [];

    const text = await writeOverview({
      question: 'вопрос',
      ask: 'вопрос',
      thesis: '',
      sections: [],
      llm: llmOf(sent),
      config: config(),
      state: state(),
      emit: (event) => events.push(event),
    });

    expect(text).toBe('');
    expect(sent).toEqual([]);
    expect(events).toEqual([]);
  });
});
