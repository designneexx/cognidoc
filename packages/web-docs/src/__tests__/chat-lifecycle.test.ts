import { afterEach, describe, expect, it, vi } from 'vitest';
import { controlRun, rateRun, runChat, type ChatEvent } from '../ask/chat';
import { applyResearchEvent, historyOf, withRunState } from '../ask/lifecycle';
import type { ChatTurn } from '../ask/turn';

const run = { runId: 'run/one', controlToken: 'secret' };
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('управление исследованием', () => {
  it('пауза и продолжение обращаются к серверу, сохраняя соединение', async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ state: 'paused' })));
    vi.stubGlobal('fetch', fetch);
    const controller = new AbortController();
    expect(await controlRun(run, 'pause', controller)).toBe('paused');
    expect(controller.signal.aborted).toBe(false);
    fetch.mockResolvedValueOnce(new Response(JSON.stringify({ state: 'running' })));
    await controlRun(run, 'resume', controller);
    expect(controller.signal.aborted).toBe(false);
    expect(fetch.mock.calls.map(([url, init]) => [url, JSON.parse(init.body)])).toEqual([
      ['/api/chat/run%2Fone/control', { action: 'pause', token: 'secret' }],
      ['/api/chat/run%2Fone/control', { action: 'resume', token: 'secret' }],
    ]);
  });

  it('закрывает поток только после подтверждённой сервером остановки', async () => {
    let respond!: (response: Response) => void;
    vi.stubGlobal(
      'fetch',
      vi.fn().mockReturnValue(
        new Promise<Response>((resolve) => {
          respond = resolve;
        }),
      ),
    );
    const controller = new AbortController();
    const stopped = controlRun(run, 'stop', controller);
    expect(controller.signal.aborted).toBe(false);
    respond(new Response(JSON.stringify({ state: 'cancelled' })));
    await stopped;
    expect(controller.signal.aborted).toBe(true);
  });

  it('ошибка управления не маскируется локальной остановкой', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(new Response(JSON.stringify({ error: 'expired' }), { status: 403 })),
    );
    const controller = new AbortController();
    await expect(controlRun(run, 'stop', controller)).rejects.toThrow('expired');
    expect(controller.signal.aborted).toBe(false);
  });

  it('запоздавший stop не закрывает поток уже завершившегося ответа', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(new Response(JSON.stringify({ state: 'completed' }))),
    );
    const controller = new AbortController();
    expect(await controlRun(run, 'stop', controller)).toBe('completed');
    expect(controller.signal.aborted).toBe(false);
  });

  it('пауза сохраняет текст и находки, stop сохраняет частичный результат', () => {
    let turn: ChatTurn = {
      role: 'assistant',
      content: 'Уже найденное',
      process: { working: true, error: false, lines: [] },
    };
    turn = applyResearchEvent(turn, { type: 'run', ...run });
    turn = applyResearchEvent(turn, {
      type: 'research',
      round: 1,
      note: 'Найден импорт',
      paths: ['a.ts'],
    });
    turn = applyResearchEvent(turn, { type: 'run-state', state: 'paused' });
    expect(turn.content).toBe('Уже найденное');
    expect(turn.research?.[0]?.paths).toEqual(['a.ts']);
    expect(turn.process?.working).toBe(false);
    turn = withRunState(turn, 'running');
    expect(turn.process?.working).toBe(true);
    turn = withRunState(turn, 'cancelled');
    expect(withRunState(turn, 'running')).toBe(turn);
    expect(turn.content).toBe('Уже найденное');
  });
});

describe('уточнение и обратная связь', () => {
  it('длинный диалог не превышает окно истории HTTP API и остаётся целым локально', () => {
    const turns: ChatTurn[] = Array.from({ length: 30 }, (_, index) => ({
      role: 'user',
      content: `question ${index}`,
    }));
    expect(historyOf(turns)).toHaveLength(20);
    expect(historyOf(turns)[0]?.content).toBe('question 10');
    const large: ChatTurn = { role: 'assistant', content: 'a'.repeat(250_000) };
    expect(historyOf([large])[0]?.content.length).toBe(120_000);
    expect(large.content.length).toBe(250_000);
  });
  it('передаёт серверу родителя и историю, принимает прогресс до готового ответа', async () => {
    const events: ChatEvent[] = [
      { type: 'run', ...run },
      { type: 'research', round: 1, note: 'Найден обработчик', paths: ['api.ts'] },
      { type: 'run-state', state: 'completed' },
    ];
    const fetch = vi
      .fn()
      .mockResolvedValue(
        new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('')),
      );
    vi.stubGlobal('fetch', fetch);
    const history = historyOf([
      { role: 'user', content: 'Как это работает?' },
      {
        role: 'assistant',
        content: '',
        summary: 'Сводка',
        sections: [
          { index: 0, title: 'HTTP', summary: '', body: 'Полное объяснение', writing: false },
        ],
      },
    ]);
    const received: ChatEvent[] = [];
    await runChat(
      'Проверь обработку ошибок',
      history,
      (event) => received.push(event),
      undefined,
      'full',
      run,
    );
    expect(received).toEqual(events);
    const body = JSON.parse(fetch.mock.calls[0]?.[1].body);
    expect(body).toMatchObject({
      question: 'Проверь обработку ошибок',
      parentRunId: 'run/one',
      parentToken: 'secret',
    });
    expect(body.history[1].content).toContain('Полное объяснение');
  });

  it('сохраняет оценку на сервере с токеном конкретного ответа', async () => {
    const fetch = vi.fn().mockResolvedValue(new Response('{"ok":true}'));
    vi.stubGlobal('fetch', fetch);
    await rateRun(run, 'good');
    expect(fetch.mock.calls[0]?.[0]).toBe('/api/chat/run%2Fone/feedback');
    expect(JSON.parse(fetch.mock.calls[0]?.[1].body)).toEqual({ rating: 'good', token: 'secret' });
  });

  it('передаёт адреса только при продолжении, с исходным режимом и областью чата', async () => {
    const fetch = vi.fn().mockImplementation(async () => new Response(''));
    vi.stubGlobal('fetch', fetch);
    const read = [{ path: 'entry.ts', fromLine: 3, toLine: 9 }];
    await runChat('Дочитай', [], vi.fn(), undefined, 'short', run, undefined, read);
    await runChat('Дочитай', [], vi.fn(), undefined, 'chat', undefined, { galaxyName: 'front' }, [
      { path: 'front:entry.ts' },
    ]);
    await runChat('Обычный вопрос', [], vi.fn());
    const bodies = fetch.mock.calls.map(([, options]) => JSON.parse(options.body));
    expect(bodies[0]).toMatchObject({
      mode: 'short',
      parentRunId: run.runId,
      parentToken: run.controlToken,
      continuationRead: read,
    });
    expect(bodies[1]).toMatchObject({
      scope: { galaxyName: 'front' },
      continuationRead: [{ path: 'front:entry.ts' }],
    });
    expect(bodies[1]).not.toHaveProperty('parentToken');
    expect(bodies[2]).not.toHaveProperty('continuationRead');
  });
});
