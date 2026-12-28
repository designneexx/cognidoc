import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isAbsolute, relative } from 'node:path';
import {
  assertNoLinks,
  assertPlanTarget,
  assertSameTarget,
  planTargetSchema,
  resolveInside,
  workspaceRootId,
  type PlanTarget,
} from '@cognidoc/apply';
import {
  advance,
  completePlans,
  localProposal,
  partialPlan,
  reviewContext,
  stepText,
  strings,
  textOf,
} from './chatPayload';
import type { Binding, SharedTurn, World } from './chatSync';
import { readVerification, type SuggestedRead } from './chatVerification';
import { recordProgress, type PlanProgress } from './planProgress';
import { ServerClient, type PlanLink } from './serverClient';
export type { Proposal } from './chatPayload';

export type Turn = { role: 'user' | 'assistant'; content: string };
export type WikiRun = { runId: string; controlToken: string };
export type Continuation = { parent?: WikiRun; read?: SuggestedRead[] };
const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
export type Publication = {
  etag: string | null;
  mode: 'fast' | 'full';
  graph: boolean;
  complete: boolean;
  files?: Record<string, string>;
};

type RecordValue = Record<string, unknown>;
function record(value: unknown): value is RecordValue {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function localOrigin(address: string): string {
  const url = new URL(address);
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  )
    throw new Error('Для чата укажите локальный адрес RAG, например http://127.0.0.1:4455.');
  return url.origin;
}

// Cognidoc отправляет по одному JSON на строку data, включая в конце явный done.
async function* events(response: Response): AsyncGenerator<RecordValue> {
  if (!response.body || !response.headers.get('content-type')?.includes('text/event-stream'))
    throw new Error('Ожидался поток событий сервиса Cognidoc RAG.');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      buffer += decoder.decode(value, { stream: !done });
      const lines = buffer.split('\n');
      buffer = done ? '' : lines.pop()!;
      for (const line of lines) {
        if (!line.startsWith('data:')) continue;
        const event: unknown = JSON.parse(line.slice(5));
        if (!record(event)) throw new Error('Повреждённое событие RAG.');
        if (event.type === 'error') throw new Error(String(event.message || 'Ошибка RAG'));
        yield event;
      }
      if (done) break;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  throw new Error('Поток RAG оборвался до завершения. Повторите запрос.');
}

export class RagClient {
  readonly origin: string;
  constructor(
    address: string,
    readonly root: string,
  ) {
    this.origin = localOrigin(address);
  }

  private async request(path: string, signal: AbortSignal, method: string, body?: unknown) {
    let response: Response;
    try {
      response = await fetch(this.origin + path, {
        method,
        signal,
        redirect: 'error',
        ...(body
          ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
          : {}),
      });
    } catch {
      signal.throwIfAborted();
      throw new Error(
        'Проверьте запуск RAG и адрес cognidocApply.serverUrl (' + this.origin + ').',
      );
    }
    if (!response.ok && !(response.status === 404 && path.startsWith('/api/documentation'))) {
      const error = await response.json().catch(() => null);
      throw new Error(
        'RAG HTTP ' + response.status + (record(error) && error.error ? ' · ' + error.error : ''),
      );
    }
    return response;
  }

  private async verify(signal: AbortSignal, details = false) {
    const response = await this.request(
      '/api/documentation?published=1&rootId=' + (await workspaceRootId(this.root)),
      signal,
      details ? 'GET' : 'HEAD',
    );
    const source = decodeURIComponent(response.headers.get('x-source-root') ?? '');
    if (!isAbsolute(source) || relative(this.root, source)) {
      await response.body?.cancel();
      throw new Error(
        'Корень RAG (' +
          (source || 'не указан') +
          ') не совпадает с папкой ' +
          this.root +
          '. Проверьте порт и публикацию.',
      );
    }
    try {
      const header = response.headers.get('x-cognidoc-target');
      const target =
        header === null
          ? undefined
          : planTargetSchema.parse(JSON.parse(decodeURIComponent(header)));
      if (target) await assertPlanTarget(this.root, target);
      const world = response.headers.get('x-cognidoc-world') === '1';
      const chats = response.headers.get('x-cognidoc-chats') === '1';
      if (world && !target) throw new Error('Сервер не подтвердил галактику открытой папки.');
      return { response, target, world, chats };
    } catch (error) {
      await response.body?.cancel();
      throw error;
    }
  }

  async identify(signal: AbortSignal): Promise<Binding> {
    const { target, world, chats } = await this.verify(signal);
    return { target, world, chats };
  }

  async chatScope(signal: AbortSignal) {
    const res = await this.request('/api/health', signal, 'GET');
    const config: unknown = await res.json();
    return record(config) && typeof config.chatScope === 'string' ? config.chatScope : undefined;
  }

  async helped(run: WikiRun, signal: AbortSignal) {
    const binding = await this.identify(signal);
    if (binding.world) throw new Error('В этой вселенной оценка недоступна.');
    await this.request('/api/chat/' + encodeURIComponent(run.runId) + '/feedback', signal, 'POST', {
      token: run.controlToken,
      rating: 'good',
    });
  }

  async verifyPlan(signal: AbortSignal, plan: PlanLink) {
    const binding = await this.identify(signal);
    assertSameTarget(plan.target, binding.target);
    if (!binding.world) return plan;
    const plans = await new ServerClient().listPlans(this.origin, binding.target!.rootId, signal);
    const current = plans.find((p) => p.id === plan.id);
    if (!current) throw new Error('План недоступен для этой галактики. Обновите список планов.');
    assertSameTarget(plan.target, current.target);
    return current;
  }

  async publication(signal: AbortSignal): Promise<Publication> {
    const { response } = await this.verify(signal, true);
    if (response.status === 404) return { etag: null, mode: 'fast', graph: false, complete: false };
    const doc = await response.json();
    const meta = record(doc) && record(doc.generation) ? doc.generation : {};
    if (meta.mode !== 'full' && meta.mode !== 'fast')
      throw new Error('Не удалось определить режим публикации.');
    return {
      mode: meta.mode,
      graph: meta.nodeGraph === true,
      complete: meta.complete === true && !meta.dryRun,
      etag: response.headers.get('etag'),
      files: meta.fileFingerprints as Publication['files'],
    };
  }

  async reload(previous: Publication, paths: string[], signal: AbortSignal) {
    const current = await this.publication(signal);
    if (
      !current.etag ||
      current.etag === previous.etag ||
      !current.complete ||
      current.mode !== previous.mode ||
      current.graph !== previous.graph
    )
      throw new Error(
        'Нет новой полной публикации в выбранном режиме. Проверьте вывод генератора и индекс.',
      );
    for (const path of paths) {
      signal.throwIfAborted();
      const file = resolveInside(this.root, path);
      await assertNoLinks(this.root, file);
      const fingerprint = createHash('sha256')
        .update(await readFile(file, 'utf8'))
        .digest('hex');
      if (current.files?.[path.replaceAll('\\', '/')] !== fingerprint)
        throw new Error(
          'Новая публикация не подтверждает текущую версию ' +
            path +
            '. Проверьте исключения и файлы на диске.',
        );
    }
    const { world } = await this.identify(signal);
    const result = await this.request(
      '/api/reload' + (world ? '?rootId=' + (await workspaceRootId(this.root)) : ''),
      signal,
      'POST',
    );
    const data = await result.json();
    if (
      !record(data) ||
      typeof data.pages !== 'number' ||
      (await this.verify(signal)).response.headers.get('etag') !== current.etag
    )
      throw new Error('Не удалось подтвердить загрузку нового поколения RAG.');
    return data.pages;
  }

  async ask(
    input: {
      mode: 'wiki' | 'plan';
      text: string;
      history: Turn[];
      context?: string;
      progress?: PlanProgress;
      binding?: Binding;
      world?: World;
      targets?: PlanTarget[];
      chatMode?: 'chat' | 'short' | 'reasoning';
      shared?: SharedTurn;
      continuation?: Continuation;
    },
    update: (text: string, status: string, immediate: boolean) => void,
    signal: AbortSignal,
  ) {
    const { mode, text, context, history } = input;
    const binding = await this.verify(signal);
    const { response: server, target } = binding;
    if (input.binding) {
      assertSameTarget(input.binding.target, target);
      if (input.binding.world !== binding.world || input.binding.chats !== binding.chats)
        throw new Error('Настройки RAG изменились. Обновите список чатов.');
    }
    const turn: SharedTurn = input.shared ?? { role: 'assistant', content: '' };
    const parent = binding.world ? undefined : input.continuation?.parent;
    const scope = binding.world ? (input.world?.scope ?? 'all') : undefined;
    const targetGalaxy =
      input.world?.targetGalaxy ?? (scope && scope !== 'all' ? scope.galaxyName : undefined);
    const lastTarget = targetGalaxy
      ? input.targets?.find((t) => t.galaxyName === targetGalaxy)
      : undefined;
    if (mode === 'plan' && context && server.headers.get('x-cognidoc-plan-context') !== '1')
      throw new Error(
        'Для повторной правки с диагностикой пересоберите и перезапустите Cognidoc RAG с поддержкой context.',
      );
    const response =
      mode === 'wiki'
        ? await this.request('/api/chat', signal, 'POST', {
            question: text,
            mode: input.chatMode ?? 'chat',
            scope,
            parentRunId: parent?.runId,
            parentToken: parent?.controlToken,
            continuationRead: input.continuation?.read,
            history: history
              .slice(-10)
              .map(({ role, content }) => ({ role, content: content.slice(0, 12000) })),
          })
        : await this.request('/api/plan', signal, 'POST', {
            task: text,
            context,
            ...(binding.world
              ? {
                  scope,
                  targetGalaxy,
                  target: lastTarget,
                  targets: !targetGalaxy ? input.targets : undefined,
                }
              : { target }),
          });
    let answer = '';
    let status = '';
    let summary = '';
    let run: WikiRun | undefined;
    const trace: string[] = [];

    const draftSteps: string[] = [];
    for await (const event of events(response)) {
      signal.throwIfAborted();
      if (mode === 'wiki' && event.type === 'run' && !binding.world) {
        const { runId, controlToken } = event;
        if (
          typeof runId === 'string' &&
          uuid.test(runId) &&
          typeof controlToken === 'string' &&
          uuid.test(controlToken)
        )
          run = { runId, controlToken };
        continue;
      }
      if (mode === 'wiki' && event.type === 'research-questions' && Array.isArray(event.items)) {
        turn.questions = {
          items: event.items.flatMap((item) =>
            record(item) &&
            typeof item.id === 'string' &&
            typeof item.text === 'string' &&
            (item.status === 'open' || item.status === 'resolved')
              ? [{ id: item.id, text: item.text, status: item.status }]
              : [],
          ),
          selectedIds: strings(event.selectedIds),
          revision: typeof event.revision === 'number' ? event.revision : 0,
          accepting: false,
        };
        continue;
      }
      if (input.progress) recordProgress(input.progress, event);
      if (event.type === 'galaxy-plan' && binding.world) {
        partialPlan(turn, event, binding, this.origin);
        answer = textOf(turn);
      }
      const phase = advance(turn, event);
      if (phase) {
        status = phase;
        if (mode === 'wiki' && event.verification !== true && trace.at(-1) !== phase)
          trace.push(phase);
      } else if (event.type === 'selection') status = 'Файлы отобраны. Читаю исходники…';
      else if (event.type === 'delta' && typeof event.text === 'string') answer += event.text;
      else if (mode === 'wiki' && event.type === 'answer-reset') {
        answer = '';
        summary = '';
        delete turn.summary;
        delete turn.sections;
        delete turn.verification;
      } else if (event.type === 'answer-done') answer = String(event.text || '');
      else if (event.type === 'answer-summary') summary = String(event.summary || '');
      else if (event.type === 'step' || event.type === 'summary') {
        if (event.type === 'summary') summary = String(event.text || '');
        else draftSteps.push(draftSteps.length + 1 + '. ' + stepText(event.step));
        answer = [summary, ...draftSteps].filter(Boolean).join('\n\n');
        status = 'Составляю план · шагов ' + draftSteps.length;
      } else if (event.type === 'done') {
        if (mode === 'plan') {
          const steps = completePlans(turn, event, binding, this.origin);
          if (input.progress) input.progress.steps = steps;
        } else {
          if (!answer.trim() && !summary && !turn.sections?.length)
            throw new Error('Вики не вернула ответ.');
          turn.content = answer;
          turn.summary = summary;
          turn.sources = strings(event.sources);
          turn.truncatedSources = strings(event.truncated);
          turn.verification = readVerification(event.verification);
          if (turn.process && record(event.usage)) turn.process.usage = event.usage;
        }
        turn.streaming = false;
        return {
          answer: textOf(turn),
          verification: turn.verification,
          review: reviewContext(turn),
          run,
          trace,
          questions: turn.questions,
          proposal: localProposal(turn, binding, this.origin),
        };
      } else if (event.type !== 'world' && event.type !== 'section-done') continue;
      turn.content = answer;
      update(answer, status, event.type === 'answer-done');
    }
    throw new Error('Пустой поток событий RAG.');
  }
}
