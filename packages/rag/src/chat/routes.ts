import { randomUUID } from 'node:crypto';
import type { Express, Response } from 'express';
import type { ResearchRun } from '../index-store/research-store';
import { log } from '../logger';
import { createQuestionGuidance, FocusError, type QuestionGuidance } from '../research/questions';
import {
  type AskRequest,
  askRequestSchema,
  controlRequestSchema,
  feedbackRequestSchema,
  focusRequestSchema,
} from '../schemas/routing';
import type { Wiki } from '../wiki';
import { createResearchControl, type ResearchControl } from './control';
import type { ChatEvent } from './events';
import { createAnswerTranscript } from './transcript';

type ActiveRun = { record: ResearchRun; control: ResearchControl; guidance: QuestionGuidance };

/** Управление принадлежит одному запуску; токен не позволяет остановить чужой запрос. */
export function registerChatRoutes(app: Express, wiki: Wiki): void {
  const active = new Map<string, ActiveRun>();
  let ready: Promise<void> | undefined;
  const prepare = (): Promise<void> =>
    (ready ??= wiki
      .index()
      .prepare()
      .catch((error: unknown) => {
        ready = undefined;
        throw error;
      }));

  app.post('/api/chat/:runId/control', async (request, response) => {
    const parsed = controlRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: 'Некорректное управление' });
      return;
    }
    const run = active.get(request.params.runId);
    if (!run || run.record.token !== parsed.data.token) {
      response.status(404).json({ error: 'Активное исследование не найдено' });
      return;
    }
    const { action } = parsed.data;
    if (action === 'pause') run.control.pause();
    else if (action === 'resume') run.control.resume();
    else run.control.stop();
    response.json({ state: run.control.state });
  });

  app.post('/api/chat/:runId/feedback', async (request, response) => {
    const parsed = feedbackRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: 'Некорректная оценка' });
      return;
    }
    try {
      await prepare();
      const current = active.get(request.params.runId);
      if (current && current.control.state !== 'completed') {
        response.status(409).json({ error: 'Исследование ещё не завершено' });
        return;
      }
      const saved = await wiki.research.rateRun(
        request.params.runId,
        parsed.data.token,
        parsed.data.rating,
      );
      if (!saved) {
        response.status(404).json({ error: 'Завершённое исследование не найдено' });
        return;
      }
      response.json({ ok: true });
    } catch (error) {
      response.status(503).json({ error: messageOf(error) });
    }
  });

  app.post('/api/chat/:runId/focus', async (request, response) => {
    const parsed = focusRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: 'Некорректный выбор вопросов' });
      return;
    }
    try {
      const run = active.get(request.params.runId);
      if (!run || run.record.token !== parsed.data.token) {
        const stored = await wiki.research.getRun(request.params.runId);
        response
          .status(stored?.token === parsed.data.token ? 409 : 404)
          .json({ error: 'Исследование недоступно для изменения; продолжите его уточнением' });
        return;
      }
      if (!['running', 'paused'].includes(run.control.state)) {
        response.status(409).json({ error: 'Исследование завершено; продолжите его уточнением' });
        return;
      }
      response.json({ revision: run.guidance.focus(parsed.data.selectedIds, parsed.data.note) });
    } catch (error) {
      response
        .status(error instanceof FocusError ? error.status : 503)
        .json({ error: messageOf(error) });
    }
  });

  app.post('/api/chat', async (request, response) => {
    const parsed = askRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: 'Некорректный запрос', details: parsed.error.issues });
      return;
    }
    const { question, mode, history, parentRunId, parentToken, continuationRead } = parsed.data;
    try {
      await prepare();
      const parent = parentRunId ? await wiki.research.getRun(parentRunId) : undefined;
      if ((parentRunId || parentToken) && (!parent || parent.token !== parentToken)) {
        response.status(404).json({ error: 'Исходное исследование не найдено' });
        return;
      }
      const approved = await wiki.research.findApproved(question);
      await streamRun({
        wiki,
        response,
        active,
        question,
        mode,
        history,
        parent,
        approved,
        continuationRead,
      });
    } catch (error) {
      if (!response.headersSent) response.status(503).json({ error: messageOf(error) });
      else if (!response.writableEnded) response.end();
    }
  });
}

type StreamParams = {
  wiki: Wiki;
  response: Response;
  active: Map<string, ActiveRun>;
  question: string;
  mode: 'chat' | 'reasoning' | 'short' | 'full';
  history?: { role: 'user' | 'assistant'; content: string }[];
  parent?: ResearchRun;
  continuationRead?: AskRequest['continuationRead'];
  approved: ResearchRun[];
};

async function streamRun(params: StreamParams): Promise<void> {
  const { wiki, response, active, question, mode, history, parent, approved } = params;
  const record: ResearchRun = {
    id: randomUUID(),
    token: randomUUID(),
    question,
    state: 'running',
    answer: '',
    trace: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...(parent ? { parentRunId: parent.id } : {}),
  };
  await wiki.research.saveRun(record);
  openStream(response);
  let alive = !response.destroyed;
  let saved = Promise.resolve();
  let saveFailure: unknown;
  let stateRevision = 0;
  let readyToComplete = false;
  let completed: Extract<ChatEvent, { type: 'done' }> | undefined;
  const transcript = createAnswerTranscript();
  const persist = (): void => {
    record.answer = transcript.text();
    record.updatedAt = new Date().toISOString();
    const snapshot = structuredClone(record);
    saved = saved
      .then(async () => {
        await wiki.research.saveRun(snapshot);
        saveFailure = undefined;
      })
      .catch((error: unknown) => {
        saveFailure = error;
      });
  };
  const send = (event: ChatEvent): void => {
    if (control.signal.aborted && event.type !== 'run' && event.type !== 'run-state') return;
    if (event.type === 'done') {
      completed = event;
      return;
    }
    transcript.accept(event);
    if (event.type !== 'delta' && event.type !== 'run' && event.type !== 'run-state')
      record.trace.push(event);
    if (
      event.type === 'research' ||
      event.type === 'research-file' ||
      event.type === 'error' ||
      event.type === 'research-questions' ||
      event.type === 'research-focus'
    )
      persist();
    if (event.type === 'error') control.finish('failed');
    if (alive && !response.writableEnded) response.write(`data: ${JSON.stringify(event)}\n\n`);
  };
  const control = createResearchControl((state) => {
    stateRevision++;
    record.state = state;
    if (state !== 'completed') persist();
    send({ type: 'run-state', state });
  });
  const guidance = createQuestionGuidance(send);
  active.set(record.id, { record, control, guidance });
  if (!alive) control.stop();
  const keepAlive = setInterval(() => {
    if (alive) response.write(': keep-alive\n\n');
  }, 15_000);
  response.on('close', () => {
    alive = false;
    clearInterval(keepAlive);
    if (!response.writableEnded) control.stop();
  });
  send({ type: 'run', runId: record.id, controlToken: record.token });
  send({ type: 'run-state', state: control.state });
  try {
    control.signal.throwIfAborted();
    await wiki.chat(question, send, {
      history,
      mode,
      parent,
      continuationRead: params.continuationRead,
      approved,
      control,
      guidance,
      isAlive: () => alive,
    });
    await control.checkpoint();
    if (control.state !== 'failed' && completed) {
      record.trace.push(completed);
      readyToComplete = true;
    } else if (control.state !== 'failed') {
      throw new Error('Исследование завершилось без ответа');
    }
  } catch (error) {
    if (!control.signal.aborted) {
      control.finish('failed');
      send({ type: 'error', message: messageOf(error) });
      log.error(`Ответ не получен: ${messageOf(error)}`);
    }
  } finally {
    guidance.close();
    while (
      readyToComplete &&
      completed &&
      alive &&
      !control.signal.aborted &&
      control.state !== 'failed'
    ) {
      try {
        await control.checkpoint();
      } catch {
        break;
      }
      const revision = stateRevision;
      record.state = 'completed';
      persist();
      await saved;
      if (saveFailure) {
        control.finish('failed');
        response.write(
          `data: ${JSON.stringify({ type: 'error', message: `Исследование не сохранено: ${messageOf(saveFailure)}` })}\n\n`,
        );
        break;
      }
      // Управление во время записи меняет ревизию. Пауза удерживает поток,
      // продолжение повторно фиксирует completed после queued paused/running.
      if (stateRevision !== revision) continue;
      control.finish('completed');
      response.write(`data: ${JSON.stringify(completed)}\n\n`);
      break;
    }
    if (control.state !== 'completed') {
      persist();
      await saved;
      if (saveFailure && alive)
        response.write(
          `data: ${JSON.stringify({ type: 'error', message: `Исследование не сохранено: ${messageOf(saveFailure)}` })}\n\n`,
        );
    }
    active.delete(record.id);
    clearInterval(keepAlive);
    if (!response.writableEnded) response.end();
  }
}

export function openStream(response: Response): void {
  response.status(200);
  response.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  response.setHeader('Cache-Control', 'no-cache, no-transform');
  response.setHeader('Connection', 'keep-alive');
  response.setHeader('X-Accel-Buffering', 'no');
  response.flushHeaders();
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : 'Неизвестная ошибка';
}
