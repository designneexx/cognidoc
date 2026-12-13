import { describe, expect, it, vi } from 'vitest';
import type { ChatEvent } from '../chat/events';
import { runChat } from '../chat/session';
import { GAP_CLOSE, GAP_OPEN } from '../chat/stages/repair';
import { loadRagConfig } from '../config';
import type { CorpusPage } from '../corpus/types';
import type { CompleteParams, Llm } from '../llm';
import { buildCorpusMap } from '../retrieve/map';

describe('исправленный одиночный ответ', () => {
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
