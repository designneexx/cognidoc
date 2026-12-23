import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isAbsolute, relative } from 'node:path';
import { assertNoLinks, resolveInside } from '@cognidoc/apply';
import { recordProgress, type PlanProgress } from './planProgress';
import type { PlanLink } from './serverClient';

export type Turn = { role: 'user' | 'assistant'; content: string };
export type Diff = { path: string; before: string; after: string };
export type Proposal = { link: PlanLink; diffs: Diff[]; operations: number };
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
function strings(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : [];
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

function stepText(step: unknown): string {
  return record(step) ? [step.file, step.title, step.action].filter(Boolean).join(' · ') : '';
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

  async verify(signal: AbortSignal, details = false) {
    const response = await this.request(
      '/api/documentation?published=1',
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
    return response;
  }

  async publication(signal: AbortSignal): Promise<Publication> {
    const response = await this.verify(signal, true);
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
    const result = await this.request('/api/reload', signal, 'POST');
    const data = await result.json();
    if (
      !record(data) ||
      typeof data.pages !== 'number' ||
      (await this.verify(signal)).headers.get('etag') !== current.etag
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
    },
    update: (text: string, status: string) => void,
    signal: AbortSignal,
  ) {
    const { mode, text, context, history } = input;
    const server = await this.verify(signal);
    if (mode === 'plan' && context && server.headers.get('x-cognidoc-plan-context') !== '1')
      throw new Error(
        'Для повторной правки с диагностикой пересоберите и перезапустите Cognidoc RAG с поддержкой context.',
      );
    const response =
      mode === 'wiki'
        ? await this.request('/api/chat', signal, 'POST', {
            question: text,
            mode: 'chat',
            history: history
              .slice(-10)
              .map(({ role, content }) => ({ role, content: content.slice(0, 12000) })),
          })
        : await this.request('/api/plan', signal, 'POST', { task: text, context });
    let answer = '';
    let status = '';
    let summary = '';
    let proposal: Proposal | undefined;
    const draftSteps: string[] = [];
    for await (const event of events(response)) {
      signal.throwIfAborted();
      if (input.progress) recordProgress(input.progress, event);
      if (event.type === 'stage') status = String(event.note || '');
      else if (event.type === 'selection') status = 'Файлы отобраны. Читаю исходники…';
      else if (event.type === 'reading') status = 'Читаю ' + event.path;
      else if (event.type === 'delta' && typeof event.text === 'string') answer += event.text;
      else if (event.type === 'answer-done') answer = String(event.text || '');
      else if (event.type === 'answer-summary') summary = String(event.summary || '');
      else if (event.type === 'step' || event.type === 'summary') {
        if (event.type === 'summary') summary = String(event.text || '');
        else draftSteps.push(draftSteps.length + 1 + '. ' + stepText(event.step));
        answer = [summary, ...draftSteps].filter(Boolean).join('\n\n');
        status = 'Составляю план · шагов ' + draftSteps.length;
      } else if (event.type === 'done') {
        if (mode === 'plan') {
          const { plan, id } = event;
          if (
            !record(plan) ||
            typeof id !== 'string' ||
            !/^[\da-f-]{36}$/i.test(id) ||
            !Array.isArray(plan.steps) ||
            !Array.isArray(plan.operations)
          )
            throw new Error('RAG не вернул план правок.');
          const link = {
            id,
            summary: String(plan.summary || 'План'),
            url: this.origin + '/build/' + id,
          };
          const diffs = Array.isArray(plan.diffs)
            ? plan.diffs.filter(
                (diff): diff is Diff =>
                  record(diff) &&
                  typeof diff.path === 'string' &&
                  typeof diff.before === 'string' &&
                  typeof diff.after === 'string',
              )
            : [];
          proposal = { link, diffs, operations: plan.operations.length };
          if (input.progress) input.progress.steps = plan.steps.length;
          const missing = strings(plan.missing);
          answer = [
            link.summary,
            ...plan.steps.map((item, i) => i + 1 + '. ' + stepText(item)),
            plan.report,
            missing.length ? 'Не найдено · ' + missing.join(', ') : '',
            !proposal.operations
              ? 'Нет операций для применения.'
              : 'Операций · ' + proposal.operations,
          ]
            .filter(Boolean)
            .join('\n\n');
        } else {
          if (!answer.trim() && !summary) throw new Error('Вики не вернула ответ.');
          const sources = strings(event.sources);
          answer = [
            summary !== answer && summary,
            answer,
            sources.length && 'Источники\n' + sources.join('\n'),
          ]
            .filter(Boolean)
            .join('\n\n');
        }
        return { answer, proposal };
      } else continue;
      update(answer, status);
    }
    throw new Error('Пустой поток событий RAG.');
  }
}
