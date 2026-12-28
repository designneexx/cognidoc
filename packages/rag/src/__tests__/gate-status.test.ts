import { describe, expect, it, vi } from 'vitest';
import type { ChatEvent } from '../chat/events';
import { runChat } from '../chat/session';
import { checkSufficiency } from '../chat/stages/gate';
import { createState } from '../chat/state';
import { createAnswerTranscript } from '../chat/transcript';
import { loadRagConfig } from '../config';
import type { CorpusPage } from '../corpus/types';
import { IncompleteResponseError, type Llm } from '../llm';
import { buildCorpusMap } from '../retrieve/map';

const config = loadRagConfig({ models: { router: 'router', answer: 'answer', heavy: 'heavy' } });
const page: CorpusPage = {
  path: 'src/price.ts',
  title: 'Цена',
  summary: 'Цена машины',
  text: 'Цена машины',
  brief: 'Цена машины',
  kind: 'page',
  capabilities: [],
  nodes: [],
  raw: 'export const price=10;',
  rawState: 'ok',
};
const source = { pages: [page], lines: () => [page.raw!], slice: () => page.raw! };
const extra = {
  ...page,
  path: 'src/discount.ts',
  title: 'Скидки',
  summary: 'Скидки',
  text: 'Скидки',
  brief: 'Скидки',
  raw: 'export const discount = 0.25;',
};
const question = 'Цена машины';
const content = 'В изученном коде значение равно 10.';
const enough = () => JSON.stringify({ enough: true, missing: [] });

function transport(gate: () => string) {
  const llm: Llm = {
    completeFull: vi.fn(),
    complete: async ({ messages }) => {
      const system = messages[0]!.content;
      if (system.includes('хватает ли материала')) return gate();
      if (system.includes('поисковые запросы')) return JSON.stringify({ queries: ['цена'] });
      if (system.includes('методолог'))
        return JSON.stringify({
          thesis: 'Цена',
          sections: [{ title: 'Значение', question: 'Что?', queries: ['цена'] }],
        });
      return 'Сводка';
    },
    stream: async (_, send) => {
      send(content);
      return { text: content, stop: 'stop' };
    },
  };
  return llm;
}

async function run(
  gate: () => string,
  options: {
    prepared?: boolean;
    reasoning?: boolean;
    maxRounds?: number;
    extraPage?: boolean;
  } = {},
) {
  const events: ChatEvent[] = [];
  const transcript = createAnswerTranscript();
  const pages = options.extraPage ? [page, extra] : [page];
  await runChat({
    question,
    source: { ...source, pages },
    map: buildCorpusMap(pages),
    llm: transport(gate),
    mode: options.reasoning ? 'reasoning' : 'chat',
    config: { ...config, maxRounds: options.maxRounds ?? 4 },
    ...(options.prepared && {
      prepared: {
        paths: [page.path],
        rounds: 1,
        calls: 1,
        chars: 30,
        limitation: 'Лимит. Не публиковать служебное описание.',
      },
    }),
    emit: (event) => {
      events.push(event);
      transcript.accept(event);
    },
  });
  return { events, text: transcript.text() };
}

describe('Достаточность материалов подтверждается явно', () => {
  it.each<[string, () => string, string, string[]]>([
    ['неподходящий формат', () => 'не JSON', 'invalid_gate_result', []],
    ['несовместимая схема', () => '{"enough":"да"}', 'invalid_gate_result', []],
    [
      'ошибка транспорта',
      (): string => {
        throw new Error('provider failed');
      },
      'gate_error',
      [],
    ],
    [
      'все пути отфильтрованы',
      () =>
        JSON.stringify({ enough: false, missing: [{ what: 'код', candidates: ['src/no.ts'] }] }),
      'no_new_candidates',
      ['код'],
    ],
    [
      'повторный запрос',
      () => JSON.stringify({ enough: false, missing: [{ what: 'код', queries: [' Цена '] }] }),
      'no_new_candidates',
      ['код'],
    ],
    ['нехватка без плана', () => JSON.stringify({ enough: false }), 'no_next_step', []],
    [
      'только описание пробела',
      () => JSON.stringify({ enough: false, missing: [{ what: '  расчёт\nскидки  ' }] }),
      'no_next_step',
      ['расчёт скидки'],
    ],
    [
      'противоречивые данные',
      () => JSON.stringify({ enough: true, missing: [{ what: 'код' }] }),
      'contradictory_gate_result',
      ['код'],
    ],
  ])('%s сохраняет причину ограничения и исходный пробел', async (_, result, reason, gaps) => {
    const gate = vi.fn(result);
    const state = createState({ question, ask: question, normalised: false, maxSectionPages: 2 });
    state.triedQueries.add('цена');
    const checked = await checkSufficiency({
      source,
      state,
      round: 1,
      emit: () => {},
      inventory: page.path,
      config,
      llm: transport(gate),
    });
    const status = reason.startsWith('no_') ? 'insufficient' : 'unknown';
    expect(checked).toEqual({ status, reason, gaps, enough: false, missing: [] });
    gate.mockClear();
    const { events, text } = await run(gate);
    expect(gate).toHaveBeenCalledOnce();
    expect(events.at(-1)).toMatchObject({ type: 'done', partial: true, verification: { reason } });
    expect(text).toContain(content);
    expect(text).not.toContain('Достаточность источников не подтверждена');
    expect(events.at(-1)).toMatchObject({ verification: { explanation: expect.any(String) } });
    expect(text).not.toContain('provider failed');
    expect(text).not.toContain('src/no.ts');
  });

  it('обрыв оценки ограничивает ответ без публикации черновика проверки', async () => {
    const { events, text } = await run(() => {
      throw new IncompleteResponseError('{"enough":true,');
    });
    expect(events.at(-1)).toMatchObject({
      type: 'done',
      partial: true,
      verification: { status: 'unknown', reason: 'gate_truncated' },
    });
    expect(text).toContain(content);
    expect(text).toBe(content);
    expect(events.at(-1)).toMatchObject({
      verification: { explanation: expect.stringContaining('лимите ответа') },
    });
    expect(text).not.toContain('enough');
  });

  it('не повторяет Gate без новых страниц и сохраняет полезный ответ', async () => {
    const gate = vi.fn(() =>
      JSON.stringify({ enough: false, missing: [{ what: 'цена', queries: ['цена машины'] }] }),
    );
    const { events, text } = await run(gate);
    expect(gate).toHaveBeenCalledOnce();
    expect(events.at(-1)).toMatchObject({
      type: 'done',
      partial: true,
      usage: { rounds: 2 },
      verification: { reason: 'no_new_material' },
    });
    expect(text).toContain(content);
  });

  it.each([false, true])(
    'показывает ограничение готового исследования, режим рассуждений %s',
    async (reasoning) => {
      const gate = vi.fn(enough);
      const { events, text } = await run(gate, { prepared: true, reasoning });
      expect(gate).not.toHaveBeenCalled();
      expect(events.at(-1)).toMatchObject({ type: 'done', partial: true });
      expect(text).toContain(content);
      expect(text).not.toContain('Достаточность источников не подтверждена');
      expect(events.at(-1)).toMatchObject({ verification: { explanation: expect.any(String) } });
      expect(text).not.toContain('служебное описание');
    },
  );

  it('не платит за проверку на последнем круге и не объявляет её пройденной', async () => {
    const gate = vi.fn(enough);
    const { events } = await run(gate, { maxRounds: 1 });
    expect(gate).not.toHaveBeenCalled();
    expect(events.at(-1)).toMatchObject({
      type: 'done',
      partial: true,
      verification: { reason: 'round_limit' },
    });
  });

  it('сохраняет прежние вопросы при сбое повторной проверки после добора', async () => {
    const gate = vi
      .fn()
      .mockReturnValueOnce(
        JSON.stringify({
          enough: false,
          missing: [
            { what: 'Правило округления', candidates: ['src/missing.ts'] },
            { what: 'Скидка по тарифу', candidates: [extra.path] },
            { what: 'Скидка по тарифу' },
          ],
        }),
      )
      .mockReturnValueOnce('неверный ответ');
    const { events, text } = await run(gate, { extraPage: true });
    expect(gate).toHaveBeenCalledTimes(2);
    expect(events.at(-1)).toMatchObject({
      type: 'done',
      partial: true,
      verification: { reason: 'invalid_gate_result' },
    });
    const done = events.at(-1);
    const unresolved = done?.type === 'done' ? done.verification?.unresolved.join('\n') : '';
    expect(unresolved).toContain('Правило округления');
    expect(unresolved?.match(/Скидка по тарифу/g)).toHaveLength(1);
    expect(text).not.toContain('src/missing.ts');
  });

  it('после успешной повторной проверки снимает предыдущие ограничения', async () => {
    const gate = vi
      .fn()
      .mockReturnValueOnce(
        JSON.stringify({
          enough: false,
          missing: [{ what: 'Скидка по тарифу', candidates: [extra.path] }],
        }),
      )
      .mockReturnValueOnce(enough());
    const { events, text } = await run(gate, { extraPage: true });
    expect(gate).toHaveBeenCalledTimes(2);
    expect(events.at(-1)).not.toHaveProperty('partial');
    expect(text).toBe(content);
  });

  it('по подтверждённой достаточности отвечает обычным способом', async () => {
    const gate = vi.fn(enough);
    const { events, text } = await run(gate);
    expect(gate).toHaveBeenCalledOnce();
    expect(events.at(-1)).not.toHaveProperty('partial');
    expect(text).toBe(content);
  });

  it('сохраняет отмену от провайдера', async () => {
    const abort = new DOMException('cancel', 'AbortError');
    await expect(
      run(() => {
        throw abort;
      }),
    ).rejects.toBe(abort);
  });
});
