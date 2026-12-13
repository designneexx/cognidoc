import { describe, expect, it, vi } from 'vitest';
import type { ChatEvent } from '../chat/events';
import { runChat } from '../chat/session';
import { loadRagConfig } from '../config';
import type { CorpusPage } from '../corpus/types';
import type { CompleteParams, Llm } from '../llm';
import { buildCorpusMap } from '../retrieve/map';

describe('answer after adaptive research', () => {
  it('keeps the decisive eleventh file in the answer context and communicates incomplete coverage', async () => {
    const pages: CorpusPage[] = Array.from({ length: 11 }, (_, i) => ({
      path: `p${i}.json`,
      title: `пакет ${i}`,
      summary: `назначение ${i}`,
      text: `метаданные ${i}`,
      brief: `пакет ${i}`,
      raw: i === 10 ? 'DECISIVE_LAST_SOURCE' : `{"name":"p${i}"}`,
      rawState: 'ok',
      nodes: [],
      capabilities: [],
      kind: 'page',
    }));
    const prompts: string[] = [];
    const llm: Llm = {
      complete: vi.fn(async () =>
        JSON.stringify({ queries: ['пакеты'], expects: 'fact', expectsLong: false }),
      ),
      completeFull: vi.fn(),
      stream: vi.fn(async (params: CompleteParams, emit: (text: string) => void) => {
        prompts.push(params.messages.map((message) => message.content).join('\n'));
        emit('Ответ по прочитанным файлам');
        return { text: 'Ответ по прочитанным файлам', stop: 'stop' as const };
      }),
    };
    const events: ChatEvent[] = [];
    await runChat({
      question: 'Что известно о пакетах?',
      source: { pages, lines: () => [], slice: () => '' },
      map: buildCorpusMap(pages),
      llm,
      config: loadRagConfig(),
      mode: 'short',
      emit: (event) => events.push(event),
      prepared: {
        paths: pages.map((page) => page.path),
        calls: 1,
        chars: 100,
        rounds: 1,
        limitation: 'Не проверены внешние вызовы',
      },
    });
    expect(prompts.join('\n')).toContain('DECISIVE_LAST_SOURCE');
    expect(prompts.join('\n')).toContain('Не проверены внешние вызовы');
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'done', sources: pages.map((page) => page.path) }),
    );
  });
});
