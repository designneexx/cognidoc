import { contextInputTokens, estimateContextMessagesTokens } from '@cognidoc/contracts';
import { describe, expect, it, vi } from 'vitest';
import type { ChatEvent } from '../chat/events';
import { runChat } from '../chat/session';
import { GAP_CLOSE, GAP_OPEN } from '../chat/stages/repair';
import { reduceQuestion } from '../chat/stages/understand';
import { createState } from '../chat/state';
import { loadRagConfig } from '../config';
import type { CorpusPage } from '../corpus/types';
import type { CompleteParams, Llm } from '../llm';
import { buildCorpusMap } from '../retrieve/map';

const config = loadRagConfig({
  contextTokens: 32768,
  contextCharBudget: 1_000_000,
  fastContextChars: 1_000_000,
});
function page(index: number): CorpusPage {
  const path = `src/file-${index}.ts`;
  return {
    path,
    title: path,
    summary: 'Назначение '.repeat(500),
    brief: 'Описание '.repeat(300),
    text: 'Материал '.repeat(4000),
    raw: `${'// прочий исходник\n'.repeat(5000)}\nexport const TARGET_LIMIT = 37;`,
    rawState: 'ok',
    kind: 'page',
    nodes: [],
    capabilities: [],
  };
}

describe('ответы с окном 32K', () => {
  it('сжимает все части длинного вопроса и затем объединяет их требования в ограниченный запрос', async () => {
    const question =
      'Проверь правило обработки ошибки. '.repeat(12_000) + ' ОБЯЗАТЕЛЬНО СОХРАНИ ХВОСТ';
    const seen: string[] = [];
    const complete = vi.fn(async (params: CompleteParams) => {
      expect(estimateContextMessagesTokens(params.messages)).toBeLessThanOrEqual(
        contextInputTokens(32768),
      );
      const text = params.messages.at(-1)!.content;
      seen.push(text);
      return text.includes('ОБЯЗАТЕЛЬНО СОХРАНИ ХВОСТ') || text.includes('Сохранить хвост.')
        ? 'Сохранить хвост. ' + 'Условие. '.repeat(200)
        : 'Условие. '.repeat(200);
    });
    const result = await reduceQuestion({
      question,
      config,
      state: createState({ question, ask: question, normalised: false, maxSectionPages: 3 }),
      llm: { complete, completeFull: vi.fn(), stream: vi.fn() },
    });
    expect(result.normalised).toBe(true);
    expect(result.ask.length).toBeLessThanOrEqual(config.deepQuestionChars);
    expect(result.ask).toContain('Сохранить хвост.');
    expect(seen.some((text) => text.includes('ОБЯЗАТЕЛЬНО СОХРАНИ ХВОСТ'))).toBe(true);
    expect(complete.mock.calls.length).toBeGreaterThan(10);
  }, 30_000);
  it.each(['chat', 'reasoning'] as const)(
    'ограничивает все вызовы %s, включая историю и дочитывание',
    async (mode) => {
      const pages = Array.from({ length: 30 }, (_, index) => page(index));
      const events: ChatEvent[] = [];
      const calls: CompleteParams[] = [];
      const check = (params: CompleteParams): string => {
        calls.push(params);
        expect(estimateContextMessagesTokens(params.messages)).toBeLessThanOrEqual(
          contextInputTokens(32768),
        );
        return params.messages.map((message) => message.content).join('\n');
      };
      const complete = vi.fn(async (params: CompleteParams) => {
        const text = check(params);
        if (text.includes('ЧЕРНОВИК ОТВЕТА')) return 'TARGET_LIMIT равен 37 по исходнику.';
        if (text.includes('Построй план ответа'))
          return JSON.stringify({
            thesis: 'Лимит равен 37',
            sections: [
              {
                title: 'Лимит',
                question: 'Чему равен TARGET_LIMIT?',
                why: '',
                queries: ['TARGET_LIMIT'],
              },
              {
                title: 'Источники',
                question: 'Где задан TARGET_LIMIT?',
                why: '',
                queries: ['TARGET_LIMIT'],
              },
              {
                title: 'Проверка',
                question: 'Как проверить TARGET_LIMIT?',
                why: '',
                queries: ['TARGET_LIMIT'],
              },
            ],
          });
        if (text.includes('Сводка стоит перед разделами')) return 'Лимит равен 37.';
        return JSON.stringify({ queries: ['TARGET_LIMIT'], expects: 'fact', expectsLong: true });
      });
      const llm: Llm = {
        complete,
        completeFull: vi.fn(),
        stream: vi.fn(async (params, emit) => {
          const text = check(params);
          expect(text).toContain('TARGET_LIMIT = 37');
          const answer = `Предварительный ответ.\n${GAP_OPEN}\nsrc/file-0.ts:5002-5002\n${GAP_CLOSE}`;
          emit(answer);
          return { text: answer, stop: 'stop' as const };
        }),
      };
      await runChat({
        question: 'Чему равен TARGET_LIMIT?',
        mode,
        config,
        llm,
        source: {
          pages,
          lines: (path) => pages.find((item) => item.path === path)!.raw!.split('\n'),
          slice: () => '',
        },
        map: buildCorpusMap(pages),
        history: [
          { role: 'user', content: 'Прошлый вопрос '.repeat(20_000) },
          { role: 'assistant', content: 'Прошлый ответ '.repeat(20_000) },
        ],
        prepared: { paths: pages.map((item) => item.path), rounds: 1, calls: 0, chars: 0 },
        emit: (event) => events.push(event),
      });
      expect(events.filter((event) => event.type === 'error')).toEqual([]);
      expect(events.at(-1)?.type).toBe('done');
      expect(calls.length).toBeGreaterThan(2);
      expect(
        calls.some((call) =>
          call.messages.some((message) => message.content.includes('ДОПОЛНИТЕЛЬНО ПРОЧИТАНО:')),
        ),
      ).toBe(true);
    },
    30_000,
  );
});
