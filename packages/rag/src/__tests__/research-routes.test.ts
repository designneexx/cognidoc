import type { Server } from 'node:http';
import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RunControl } from '../chat/control';
import type { ChatEvent } from '../chat/events';
import { registerChatRoutes } from '../chat/routes';
import { createMemoryResearchStore } from '../index-store/research-store';
import type { QuestionGuidance } from '../research/questions';
import type { Wiki } from '../wiki';

const servers: Server[] = [];
const connections: AbortController[] = [];
afterEach(async () => {
  connections.splice(0).forEach((controller) => controller.abort());
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    ),
  );
});

async function setup(chat: Wiki['chat'], research = createMemoryResearchStore()) {
  const app = express();
  app.use(express.json());
  const wiki = { research, chat, index: () => ({ prepare: async () => {} }) } as unknown as Wiki;
  registerChatRoutes(app, wiki);
  const server = await new Promise<Server>((resolve) => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  servers.push(server);
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No test address');
  return { research, base: `http://127.0.0.1:${address.port}` };
}

async function post(base: string, path: string, body: unknown, signal?: AbortSignal) {
  return fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  });
}

async function start(base: string, body: unknown = { question: 'How?' }) {
  const controller = new AbortController();
  connections.push(controller);
  const response = await post(base, '/api/chat', body, controller.signal);
  const events: ChatEvent[] = [];
  const reader = response.body!.getReader();
  const done = (async () => {
    let buffer = '';
    const decoder = new TextDecoder();
    while (true) {
      const part = await reader.read();
      if (part.done) return;
      buffer += decoder.decode(part.value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      lines
        .filter((line) => line.startsWith('data: '))
        .forEach((line) => events.push(JSON.parse(line.slice(6)) as ChatEvent));
    }
  })().catch(() => {});
  await vi.waitFor(() => expect(events.some((event) => event.type === 'run')).toBe(true));
  const run = events.find((event) => event.type === 'run')! as Extract<ChatEvent, { type: 'run' }>;
  return { events, done, run, controller };
}

const completed: ChatEvent = {
  type: 'done',
  sources: ['src/a.ts'],
  truncated: [],
  usage: { calls: 1, chars: 10, pages: 1, rounds: 1 },
};

describe('HTTP управление исследованиями', () => {
  it('передаёт адреса уточнения без parent и отклоняет неверные диапазоны до старта', async () => {
    const chat = vi.fn<Wiki['chat']>(async (_, emit) => emit(completed));
    const { base } = await setup(chat);
    const question = 'Уточни роль функции';
    const read = { path: 'src/code.ts', fromLine: 10, toLine: 209 };
    for (const continuationRead of [
      [{ ...read, toLine: 210 }],
      [{ ...read, toLine: 9 }],
      [{ ...read, fromLine: 0 }],
      [{ path: 'x'.repeat(401) }],
      Array(7).fill(read),
    ]) {
      expect((await post(base, '/api/chat', { question, continuationRead })).status).toBe(400);
    }
    const current = await start(base, { question, continuationRead: [read] });
    await current.done;
    expect(chat).toHaveBeenCalledOnce();
    expect(chat.mock.calls[0]?.[2]?.continuationRead).toEqual([read]);
  });

  it('сохраняет описание файла до окончания ответа и без других событий исследования', async () => {
    let finish!: () => void;
    const waiting = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const description: ChatEvent = {
      type: 'research-file',
      path: 'src/a.ts',
      round: 2,
      stage: 'source',
      descriptionKind: 'research',
      description: 'Разбирает ответ модели и проверяет схему.',
      edges: [],
    };
    const { base, research } = await setup(async (_question, emit) => {
      emit(description);
      await waiting;
      emit(completed);
    });
    const current = await start(base);
    try {
      await vi.waitFor(async () => {
        const saved = await research.getRun(current.run.runId);
        expect(saved?.trace).toContainEqual(description);
        expect(saved?.state).toBe('running');
      });
    } finally {
      finish();
      await current.done;
    }
  });

  it('возвращает JSON 503 при отказе базы во время поиска завершённого исследования для focus', async () => {
    const research = createMemoryResearchStore();
    vi.spyOn(research, 'getRun').mockRejectedValue(new Error('storage unavailable'));
    const { base } = await setup(async () => {}, research);
    const response = await post(base, '/api/chat/missing/focus', {
      token: '00000000-0000-4000-8000-000000000000',
      selectedIds: [],
      note: 'Уточнение',
    });
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'storage unavailable' });
  });
  it('принимает выбор вопросов во время исследования, сохраняет его и закрывает перед письмом', async () => {
    let guidance!: QuestionGuidance;
    let finish!: () => void;
    const writing = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const { base, research } = await setup(async (_question, emit, options) => {
      guidance = options!.guidance!;
      guidance.initialize(['Назначение', 'Запуск'], 'Вопрос');
      await writing;
      emit(completed);
    });
    const current = await start(base);
    const path = `/api/chat/${current.run.runId}/focus`;
    const token = current.run.controlToken;
    expect(
      (
        await post(base, path, {
          token: '00000000-0000-4000-8000-000000000000',
          selectedIds: ['q1'],
          note: '',
        })
      ).status,
    ).toBe(404);
    expect((await post(base, path, { token, selectedIds: ['unknown'], note: '' })).status).toBe(
      400,
    );
    const focused = await post(base, path, { token, selectedIds: ['q2'], note: 'Покажи команду' });
    expect(focused.status).toBe(200);
    expect(await focused.json()).toEqual({ revision: 2 });
    expect(guidance.question('Вопрос')).toContain('Покажи команду');
    guidance.close();
    expect((await post(base, path, { token, selectedIds: ['q1'], note: '' })).status).toBe(409);
    finish();
    await current.done;
    expect((await research.getRun(current.run.runId))?.trace).toContainEqual({
      type: 'research-focus',
      selectedIds: ['q2'],
      note: 'Покажи команду',
      revision: 2,
    });
  });

  it('принимает раннее уточнение до первой декомпозиции и не включает все пункты заново', async () => {
    let guidance!: QuestionGuidance;
    let finish!: () => void;
    const waiting = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const { base } = await setup(async (_question, emit, options) => {
      guidance = options!.guidance!;
      await waiting;
      emit(completed);
    });
    const current = await start(base);
    const response = await post(base, `/api/chat/${current.run.runId}/focus`, {
      token: current.run.controlToken,
      selectedIds: [],
      note: 'Только установка',
    });
    expect(response.status).toBe(200);
    guidance.initialize(['Установка', 'Архитектура'], 'Вопрос');
    expect(guidance.snapshot().selectedIds).toEqual([]);
    expect(guidance.question('Вопрос')).toContain('Только установка');
    finish();
    await current.done;
  });

  it('сохраняет граф и ответ, принимает оценку и передаёт родителя уточнения после завершения', async () => {
    const chat = vi.fn<Wiki['chat']>(async (_question, emit) => {
      emit({
        type: 'research-file',
        path: 'src/a.ts',
        round: 1,
        stage: 'documentation',
        description: 'Сгенерированное описание файла',
        edges: [],
      });
      emit({
        type: 'research',
        round: 1,
        note: 'Read',
        paths: ['src/a.ts'],
        edges: [],
        fingerprints: { 'src/a.ts': 'hash' },
      });
      emit({ type: 'delta', text: 'Actual answer' });
      emit(completed);
    });
    const { base, research } = await setup(chat);
    const initial = await start(base);
    await initial.done;
    expect(chat.mock.calls[0]?.[2]?.mode).toBe('chat');
    expect(await research.getRun(initial.run.runId)).toMatchObject({
      answer: 'Actual answer',
      state: 'completed',
      trace: expect.arrayContaining([
        expect.objectContaining({ type: 'research' }),
        expect.objectContaining({
          type: 'research-file',
          description: 'Сгенерированное описание файла',
        }),
      ]),
    });
    const feedback = await post(base, `/api/chat/${initial.run.runId}/feedback`, {
      token: initial.run.controlToken,
      rating: 'good',
    });
    expect(feedback.status).toBe(200);
    const refinement = await start(base, {
      question: 'Also show entry',
      parentRunId: initial.run.runId,
      parentToken: initial.run.controlToken,
      mode: 'reasoning',
    });
    await refinement.done;
    expect(chat.mock.calls[1]?.[2]).toMatchObject({
      parent: { id: initial.run.runId, rating: 'good' },
      approved: [],
      mode: 'reasoning',
    });
  });

  it('не сообщает успешное завершение, если ответ и граф не удалось сохранить', async () => {
    const research = createMemoryResearchStore();
    const save = research.saveRun.bind(research);
    vi.spyOn(research, 'saveRun').mockImplementation(async (run) => {
      if (run.state === 'completed') throw new Error('storage failed');
      await save(run);
    });
    const { base } = await setup(async (_question, emit) => {
      emit({ type: 'delta', text: 'Answer' });
      emit(completed);
    }, research);
    const current = await start(base);
    await current.done;
    expect(current.events).not.toContainEqual({ type: 'run-state', state: 'completed' });
    expect(current.events.some((event) => event.type === 'done')).toBe(false);
    expect(current.events).toContainEqual({ type: 'run-state', state: 'failed' });
    expect(current.events).toContainEqual({
      type: 'error',
      message: 'Исследование не сохранено: storage failed',
    });
    expect((await research.getRun(current.run.runId))?.state).toBe('failed');
  });

  it('сохраняет полный ответ по разделам со сводкой без дублирования потока', async () => {
    const { base, research } = await setup(async (_question, emit) => {
      emit({ type: 'section', index: 0, title: 'Entry point', phase: 'start' });
      emit({ type: 'delta', text: 'Body part', section: 0 });
      emit({ type: 'section-summary', index: 0, summary: 'Section summary' });
      emit({
        type: 'section-done',
        index: 0,
        title: 'Entry point',
        summary: 'Section summary',
        body: 'Body part complete',
      });
      emit({ type: 'answer-summary', summary: 'Overview', truncated: [] });
      emit(completed);
    });
    const current = await start(base);
    await current.done;
    expect((await research.getRun(current.run.runId))?.answer).toBe(
      'Overview\n\n## Entry point\n\nSection summary\n\nBody part complete',
    );
  });

  it('сохраняет исправленный окончательный ответ вместо черновых фрагментов', async () => {
    const { base, research } = await setup(async (_question, emit) => {
      emit({ type: 'delta', text: 'Incorrect draft' });
      emit({ type: 'answer-done', text: 'Verified final [source](src/a.ts)' });
      emit(completed);
    });
    const current = await start(base);
    await current.done;
    expect((await research.getRun(current.run.runId))?.answer).toBe(
      'Verified final [source](src/a.ts)',
    );
  });

  it('пауза во время финальной записи сохраняет поток до продолжения', async () => {
    const research = createMemoryResearchStore();
    const save = research.saveRun.bind(research);
    let release!: () => void;
    let finalizing = false;
    const delayed = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.spyOn(research, 'saveRun').mockImplementation(async (run) => {
      if (run.state === 'completed' && !finalizing) {
        finalizing = true;
        await delayed;
      }
      await save(run);
    });
    const { base } = await setup(async (_question, emit) => {
      emit({ type: 'delta', text: 'Ready' });
      emit(completed);
    }, research);
    const current = await start(base);
    await vi.waitFor(() => expect(finalizing).toBe(true));
    const path = `/api/chat/${current.run.runId}/control`;
    const token = current.run.controlToken;
    expect(await (await post(base, path, { token, action: 'pause' })).json()).toEqual({
      state: 'paused',
    });
    release();
    await vi.waitFor(async () =>
      expect((await research.getRun(current.run.runId))?.state).toBe('paused'),
    );
    expect(current.events.some((event) => event.type === 'done')).toBe(false);
    expect(await (await post(base, path, { token, action: 'resume' })).json()).toEqual({
      state: 'running',
    });
    await current.done;
    expect(current.events).toContainEqual({ type: 'run-state', state: 'completed' });
    expect(current.events).toContainEqual(completed);
    expect((await research.getRun(current.run.runId))?.state).toBe('completed');
  });

  it('остановка во время финальной записи не публикует готовый ответ', async () => {
    const research = createMemoryResearchStore();
    const save = research.saveRun.bind(research);
    let release!: () => void;
    let finalizing = false;
    const delayed = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.spyOn(research, 'saveRun').mockImplementation(async (run) => {
      if (run.state === 'completed') {
        finalizing = true;
        await delayed;
      }
      await save(run);
    });
    const { base } = await setup(async (_question, emit) => {
      emit(completed);
    }, research);
    const current = await start(base);
    await vi.waitFor(() => expect(finalizing).toBe(true));
    const response = await post(base, `/api/chat/${current.run.runId}/control`, {
      token: current.run.controlToken,
      action: 'stop',
    });
    expect(await response.json()).toEqual({ state: 'cancelled' });
    release();
    await current.done;
    expect(current.events.some((event) => event.type === 'done')).toBe(false);
    expect((await research.getRun(current.run.runId))?.state).toBe('cancelled');
  });

  it('пауза и продолжение управляют тем же запуском, остановка отменяет сигнал', async () => {
    let control!: RunControl;
    const chat: Wiki['chat'] = async (_question, _emit, options) => {
      control = options!.control!;
      await new Promise<void>((_resolve, reject) =>
        control.signal.addEventListener('abort', () => reject(control.signal.reason), {
          once: true,
        }),
      );
    };
    const { base, research } = await setup(chat);
    const current = await start(base);
    const path = `/api/chat/${current.run.runId}/control`;
    const token = current.run.controlToken;
    expect(await (await post(base, path, { token, action: 'pause' })).json()).toEqual({
      state: 'paused',
    });
    let passed = false;
    const checkpoint = control.checkpoint().then(() => {
      passed = true;
    });
    await Promise.resolve();
    expect(passed).toBe(false);
    expect(await (await post(base, path, { token, action: 'resume' })).json()).toEqual({
      state: 'running',
    });
    await checkpoint;
    expect(await (await post(base, path, { token, action: 'stop' })).json()).toEqual({
      state: 'cancelled',
    });
    await current.done;
    expect(control.signal.aborted).toBe(true);
    expect((await research.getRun(current.run.runId))?.state).toBe('cancelled');
  });

  it('обрыв HTTP прекращает исследование, чужой токен не управляет им', async () => {
    let signal!: AbortSignal;
    const { base } = await setup(async (_question, _emit, options) => {
      signal = options!.control!.signal;
      await new Promise<void>((_resolve, reject) =>
        signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
      );
    });
    const current = await start(base);
    const unauthorized = await post(base, `/api/chat/${current.run.runId}/control`, {
      token: '00000000-0000-4000-8000-000000000000',
      action: 'stop',
    });
    expect(unauthorized.status).toBe(404);
    expect(signal.aborted).toBe(false);
    current.controller.abort();
    await vi.waitFor(() => expect(signal.aborted).toBe(true));
  });
});
