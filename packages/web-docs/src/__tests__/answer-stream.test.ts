import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { streamChatAnswer } from '../ask/answerStream';
import type { ChatEvent } from '../ask/chat';
import type { ChatTurn } from '../ask/turn';

vi.mock('../docs/doc', () => ({ loadDocumentation: vi.fn().mockResolvedValue(undefined) }));

const run = { runId: 'research', controlToken: 'private' };
const done: ChatEvent = {
  type: 'done',
  sources: ['handler.ts'],
  truncated: [],
  usage: { calls: 2, chars: 100, pages: 1, rounds: 1 },
};

function startAnswer() {
  let feed!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      feed = controller;
    },
  });
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(body)));
  let turn: ChatTurn = { role: 'assistant', content: '' };
  const controller = new AbortController();
  const finished = streamChatAnswer({
    question: 'Как работает обработчик?',
    history: [],
    mode: 'full',
    signal: controller.signal,
    onRun: () => {},
    update: (change) => {
      turn = change(turn);
    },
  });
  return {
    finished,
    controller,
    current: () => turn,
    send: (...events: ChatEvent[]) => {
      feed.enqueue(
        new TextEncoder().encode(
          events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''),
        ),
      );
    },
    close: () => feed.close(),
    disconnect: () => feed.error(new Error('socket closed')),
  };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('поток ответа и его жизненный цикл', () => {
  it('показывает ход проверки в процессе и оставляет замечания только в отчёте без замены текста', async () => {
    const answer = startAnswer();
    const text = 'Утверждение автора.';
    const note = 'Критик сверяет тезисы ответа с исходниками';
    answer.send(
      { type: 'run', ...run },
      { type: 'delta', text },
      { type: 'answer-done', text },
      { type: 'stage', stage: 'write', note, verification: true },
    );
    await vi.advanceTimersByTimeAsync(100);
    expect(answer.current().content).toBe(text);
    expect(answer.current().process?.lines.at(-1)).toMatchObject({ note });
    answer.send({
      ...done,
      verification: {
        status: 'insufficient',
        reason: 'round_limit',
        explanation: 'Достигнут лимит поиска.',
        confirmed: [],
        refuted: [],
        unresolved: ['Проверить источник'],
        details: {
          checked: 1,
          questions: [],
          claims: [],
          limits: [],
          citations: [],
          followUps: [note],
        },
      },
    });
    answer.close();
    await answer.finished;
    expect(answer.current().content).toBe(text);
    expect(answer.current().verification?.details?.followUps).toEqual([note]);
    expect(answer.current().process?.lines).toEqual([]);
  });

  it('оставляет запись о чтении файла, но исключает устаревшие находки и подсказки узла', async () => {
    const answer = startAnswer();
    answer.send(
      { type: 'run', ...run },
      {
        type: 'research-file',
        path: 'handler.ts',
        stage: 'cache',
        description: 'Старый код',
        descriptionKind: 'research',
        round: 1,
        edges: [],
      },
      { type: 'research', kind: 'source', note: 'Читаю', round: 1, paths: ['handler.ts'] },
      { type: 'research', kind: 'finding', note: 'Старый вывод', round: 1, paths: ['handler.ts'] },
      { type: 'research', kind: 'finding', note: 'Другой вывод', round: 1, paths: ['other.ts'] },
      { type: 'answer-done', text: 'Исправленный ответ' },
      {
        type: 'done',
        sources: ['handler.ts'],
        truncated: [],
        usage: {
          calls: 2,
          chars: 100,
          pages: 1,
          rounds: 1,
          sourceChecks: [
            { path: 'handler.ts', status: 'stale', changedDuring: true, reread: true },
          ],
        },
      },
    );
    answer.close();
    await answer.finished;
    const turn = answer.current();
    expect(turn.research?.map((entry) => entry.note)).toEqual(['Читаю', 'Другой вывод']);
    expect(turn.answerGraph?.nodes[0]).toMatchObject({
      path: 'handler.ts',
      order: 1,
      findings: [],
    });
    expect(JSON.stringify(turn)).not.toContain('Старый');
    expect(turn.content).toBe('Исправленный ответ');
  });

  it('отбрасывает черновик со всеми разделами, сохраняя ход исследования после перечитывания', async () => {
    const answer = startAnswer();
    answer.send(
      { type: 'run', ...run },
      { type: 'stage', stage: 'write', note: 'Сверяю' },
      { type: 'research', round: 1, note: 'Факт', paths: ['handler.ts'] },
      { type: 'answer-summary', summary: 'Устаревшее', truncated: [] },
      { type: 'pipeline', nodes: [], edges: [] },
      { type: 'call-flow', nodes: [], edges: [], roots: [], truncated: 0, explanation: 'Цепочка' },
      { type: 'delta', text: 'Старый текст' },
      { type: 'delta', text: 'Старый раздел', section: 1 },
      { type: 'answer-reset' },
    );
    await vi.advanceTimersByTimeAsync(120);
    expect(answer.current()).toMatchObject({
      content: '',
      sections: [],
      summary: undefined,
      pipeline: undefined,
      callFlow: undefined,
      research: [{ note: 'Факт' }],
      process: { lines: [{ note: 'Сверяю' }] },
    });
    answer.send({ type: 'delta', text: 'Обновлённый ответ' }, done);
    answer.close();
    await answer.finished;
    expect(answer.current().content).toBe('Обновлённый ответ');
  });

  it('сохраняет граф чтения и сгенерированное описание в готовом ответе', async () => {
    const answer = startAnswer();
    answer.send(
      { type: 'run', ...run },
      {
        type: 'reading',
        path: 'handler.ts',
        chars: 10,
        truncated: false,
        source: { state: 'ok', chars: 10 },
      },
      {
        type: 'research-file',
        path: 'handler.ts',
        round: 1,
        stage: 'cache',
        description: 'Обработчик из сохранённого анализа',
        edges: [],
      },
      {
        type: 'reading',
        path: 'handler.ts',
        chars: 10,
        truncated: false,
        source: { state: 'ok', chars: 10 },
      },
      done,
    );
    answer.close();
    await answer.finished;
    expect(answer.current().answerGraph?.nodes).toHaveLength(1);
    expect(answer.current().answerGraph?.nodes[0]).toMatchObject({
      path: 'handler.ts',
      order: 1,
      stage: 'cache',
      description: 'Обработчик из сохранённого анализа',
    });
  });

  it('принимает вопросы, их закрытие и сводку обычного ответа через SSE', async () => {
    const answer = startAnswer();
    answer.send(
      { type: 'run', ...run },
      {
        type: 'research-questions',
        items: [{ id: 'q1', text: 'Что проверить?', status: 'open' }],
        selectedIds: ['q1'],
        revision: 1,
        accepting: true,
      },
      { type: 'answer-summary', summary: 'Главный вывод', truncated: [] },
      { type: 'delta', text: 'Объяснение' },
    );
    await vi.advanceTimersByTimeAsync(100);
    expect(answer.current().questions?.items[0]?.text).toBe('Что проверить?');
    expect(answer.current().summary).toBe('Главный вывод');
    answer.send(
      {
        type: 'research-questions',
        items: [{ id: 'q1', text: 'Что проверить?', status: 'resolved' }],
        selectedIds: ['q1'],
        revision: 2,
        accepting: false,
      },
      done,
    );
    answer.close();
    await answer.finished;
    expect(answer.current().questions?.accepting).toBe(false);
    expect(answer.current().summary).toBe('Главный вывод');
    expect(answer.current().content).toBe('Объяснение');
  });

  it('заменяет предварительный одиночный ответ исправленной версией до завершения', async () => {
    const answer = startAnswer();
    answer.send({ type: 'run', ...run }, { type: 'delta', text: 'Неверная первая версия' });
    await vi.advanceTimersByTimeAsync(100);
    expect(answer.current().content).toBe('Неверная первая версия');
    answer.send(
      { type: 'delta', text: ' и ещё неподтверждённый фрагмент' },
      { type: 'answer-done', text: 'Исправлено по дочитанному исходнику.' },
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(answer.current().content).toBe('Исправлено по дочитанному исходнику.');
    expect(answer.current().run?.state).toBe('running');
    answer.send(done);
    answer.close();
    await answer.finished;
    await vi.advanceTimersByTimeAsync(100);
    expect(answer.current().content).toBe('Исправлено по дочитанному исходнику.');
    expect(answer.current().run?.state).toBe('completed');
  });

  it.each(['cancelled', 'failed'] as const)(
    '%s сохраняет последний фрагмент раздела до очередной перерисовки',
    async (state) => {
      const answer = startAnswer();
      answer.send(
        { type: 'run', ...run },
        { type: 'section', index: 0, title: 'Обработчик', phase: 'start' },
        { type: 'delta', section: 0, text: 'Последний найденный факт' },
        { type: 'run-state', state },
        ...(state === 'failed'
          ? [{ type: 'error', message: 'Провайдер недоступен' } as const]
          : []),
      );
      answer.close();
      await answer.finished;
      expect(answer.current().sections?.[0]).toMatchObject({
        body: 'Последний найденный факт',
        writing: false,
      });
      expect(answer.current().run?.state).toBe(state);
      expect(answer.current().streaming).toBe(false);
      expect(answer.current().error).toBe(state === 'failed' ? 'Провайдер недоступен' : undefined);
    },
  );

  it('показывает находки и раздел до завершения, сохраняет их при паузе и продолжает тот же ответ', async () => {
    const answer = startAnswer();
    answer.send(
      { type: 'run', ...run },
      { type: 'research', round: 1, note: 'Найден маршрут', paths: ['handler.ts'] },
      { type: 'section', index: 0, title: 'Маршрут', phase: 'start' },
      { type: 'delta', section: 0, text: 'Первый факт. ' },
    );
    await vi.advanceTimersByTimeAsync(100);
    expect(answer.current().sections?.[0]?.body).toBe('Первый факт. ');
    expect(answer.current().research?.[0]?.paths).toEqual(['handler.ts']);
    answer.send({ type: 'run-state', state: 'paused' });
    await vi.advanceTimersByTimeAsync(0);
    expect(answer.current().run?.state).toBe('paused');
    expect(answer.current().process?.working).toBe(false);
    expect(answer.controller.signal.aborted).toBe(false);
    answer.send(
      { type: 'run-state', state: 'running' },
      { type: 'delta', section: 0, text: 'Продолжение.' },
      { type: 'run-state', state: 'completed' },
      done,
    );
    answer.close();
    await answer.finished;
    expect(answer.current().sections?.[0]?.body).toBe('Первый факт. Продолжение.');
    expect(answer.current().run?.state).toBe('completed');
    expect(answer.current().sources).toEqual(['handler.ts']);
  });

  it('разрыв после completed до итогового done оставляет честный статус ошибки', async () => {
    const answer = startAnswer();
    answer.send(
      { type: 'run', ...run },
      { type: 'delta', text: 'Частичный ответ' },
      { type: 'run-state', state: 'completed' },
    );
    answer.close();
    await answer.finished;
    expect(answer.current().content).toBe('Частичный ответ');
    expect(answer.current().run?.state).toBe('failed');
    expect(answer.current().error).toContain('Соединение прервано');
  });

  it('ошибка закрытия транспорта после итогового done не отменяет сохранённый ответ', async () => {
    const answer = startAnswer();
    answer.send({ type: 'run', ...run }, { type: 'delta', text: 'Готовый ответ' }, done);
    await vi.advanceTimersByTimeAsync(0);
    answer.disconnect();
    await answer.finished;
    expect(answer.current().run?.state).toBe('completed');
    expect(answer.current().content).toBe('Готовый ответ');
    expect(answer.current().error).toBeUndefined();
  });
});
