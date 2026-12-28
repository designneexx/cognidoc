import { loadDocumentation } from '../docs/doc';
import { isWorldResult, type Scope } from '../world/api';
import {
  runChat,
  type AskRequestMessage,
  type ChatEvent,
  type ChatMode,
  type ChatUsage,
  type Hit,
  type MissingItem,
  type RunCredentials,
  type RunState,
} from './chat';
import { applyResearchEvent, isTerminal, withRunState } from './lifecycle';
import { pushLine, withStage } from './process';
import { checkedResearch, recordResearchGraph } from './researchGraph';
import type { AnswerCallFlow, AnswerPipeline, AnswerSection, ChatTurn, Process } from './turn';
import { readVerification, type ContinuationRead } from './verification';

const FLUSH_MS = 100;

/** Буфер потока отделён от React: пауза и остановка сохраняют все принятые фрагменты. */
export function streamChatAnswer({
  question,
  history,
  parent,
  continuationRead,
  signal,
  mode,
  update,
  onRun,
  scope,
}: {
  question: string;
  history: readonly AskRequestMessage[];
  parent?: RunCredentials;
  continuationRead?: ContinuationRead[];
  signal: AbortSignal;
  mode: ChatMode;
  update: (change: (message: ChatTurn) => ChatTurn) => void;
  onRun: (run: RunCredentials) => void;
  scope?: Scope;
}): Promise<void> {
  let text = '';
  let state: RunState = 'running';
  let receivedDone = false;
  let receivedWorld = false;
  let process: Process = { lines: [], working: true, error: false };
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** Разделы ответа: суть и тело отдельно, см. `AnswerSection`. */
  const sections: AnswerSection[] = [];
  let pipeline: AnswerPipeline | undefined;
  /** Дерево вызовов: отдельно от графа, приходит своим событием. */
  let callFlow: AnswerCallFlow | undefined;

  /** Разделы меняются на месте: копия нужна, иначе React не увидит правку. */
  const flushSections = (): void => {
    update((message) => ({
      ...message,
      process,
      sections: sections.map((section) => ({ ...section })),
    }));
  };

  const flushPipeline = (): void => {
    update((message) => ({ ...message, process, pipeline, callFlow }));
  };

  /**
   * Сброс в состояние.
   *
   * Прежде здесь стояла проверка `if (!dirty) return`, и `dirty` поднимался
   * только приходом текста. События процесса — поиск, чтение, нехватка —
   * звали flush напрямую, флаг был сброшен, и панель не обновлялась вовсе:
   * читатель видел «Пишу ответ» и «идёт» уже после того, как ответ пришёл.
   * Теперь flush пишет всегда, а троттлинг остаётся у текста.
   */
  const flush = (): void => {
    timer = undefined;

    update((message) => ({
      ...message,
      content: text,
      process,
      streaming: state === 'running',
      sections: sections.map((section) => ({ ...section })),
    }));
  };

  const schedule = (): void => {
    if (timer !== undefined) return;

    timer = setTimeout(flush, FLUSH_MS);
  };

  /** Завершение: снимает «идёт» со всех стадий, а не только с общей строки. */
  const settle = (error: boolean): void => {
    for (const section of sections) section.writing = false;
    process = {
      ...process,
      working: false,
      error,
      lines: process.lines.map((line) => (line.kind === 'stage' ? { ...line, done: true } : line)),
    };
  };

  const commit = (extra: Partial<ChatTurn>): void => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;

    update((message) => ({
      ...message,
      content: text,
      process,
      sections: sections.map((section) => ({ ...section })),
      ...extra,
    }));
  };

  const handle = (event: ChatEvent): void => {
    if (event.type === 'world') {
      if (!scope || !isWorldResult(event)) throw new Error('Некорректный контекст вселенной.');
      receivedWorld = true;
      update((message) => ({ ...message, worldResult: event }));
      return;
    }
    if (event.type === 'run') {
      onRun({ runId: event.runId, controlToken: event.controlToken });
      update((message) => applyResearchEvent(message, event));
      return;
    }
    if (event.type === 'run-state') {
      if (isTerminal(state)) return;
      // Полный результат, включая источники, подтверждает завершающий done.
      // Разрыв между completed и done не должен выглядеть успешным ответом.
      if (event.state === 'completed') return;
      state = event.state;
      if (isTerminal(state)) {
        settle(state === 'failed');
      } else process = { ...process, working: state === 'running' };
      commit({
        streaming: state === 'running',
        sections: sections.map((section) => ({ ...section })),
      });
      update((message) => applyResearchEvent(message, event));
      return;
    }
    if (
      isTerminal(state) &&
      !(state === 'completed' && event.type === 'done') &&
      !(state === 'failed' && event.type === 'error')
    )
      return;
    if (event.type === 'research') {
      update((message) => ({
        ...applyResearchEvent(message, event),
        answerGraph: recordResearchGraph(message.answerGraph, event),
        process,
      }));
      return;
    }
    if (event.type === 'research-file') {
      update((message) => ({
        ...message,
        answerGraph: recordResearchGraph(message.answerGraph, event),
      }));
      return;
    }
    if (event.type === 'research-questions') {
      update((message) => applyResearchEvent(message, event));
      return;
    }
    if (event.type === 'delta') {
      if (event.section !== undefined) {
        let section = sections.find((item) => item.index === event.section);
        if (!section) {
          section = { index: event.section, title: '', summary: '', body: '', writing: true };
          sections.push(section);
        }
        section.body += event.text;
      } else text += event.text;
      schedule();
      return;
    }

    if (event.type === 'answer-reset') {
      // Исходники изменились. Отбрасываем черновик и запланированный flush,
      // но сохраняем журнал проверки, граф чтения и выбранные вопросы.
      text = '';
      sections.length = 0;
      pipeline = undefined;
      callFlow = undefined;
      commit({ summary: undefined, verification: undefined, pipeline, callFlow });
      return;
    }
    if (event.type === 'answer-done') {
      text = event.text;
      commit({});
      return;
    }

    /**
     * Раздел приходит тремя событиями: начало, суть, готовый текст.
     *
     * Суть показывается сразу — карточка свёрнута, и кроме неё читателю
     * ничего не видно. Тело остаётся в состоянии и раскрывается по клику.
     * Пока раздел пишется, текст в `content` растёт как обычно: читатель
     * видит, что работа идёт, и может открыть подробности, не дожидаясь.
     */
    if (event.type === 'section-summary') {
      const section = sections.find((item) => item.index === event.index);
      if (section) section.summary = event.summary;
      else
        sections.push({
          index: event.index,
          title: '',
          summary: event.summary,
          body: '',
          writing: true,
        });

      flushSections();
      return;
    }

    if (event.type === 'section-done') {
      const section = sections.find((item) => item.index === event.index);

      if (section) {
        section.title = event.title;
        section.summary = event.summary;
        section.body = event.body;
        section.writing = false;
      } else {
        sections.push({
          index: event.index,
          title: event.title,
          summary: event.summary,
          body: event.body,
          writing: false,
        });
      }

      flushSections();
      return;
    }

    /**
     * Сводка приходит после разделов, а показывается над ними.
     *
     * Приходит последней, потому что суммирует всё уже написанное. Место
     * на экране задаёт `AnswerSections`: сводка стоит первой, пока разделы
     * ещё пишутся, — там же идущая строка о том, что она собирается.
     */
    if (event.type === 'answer-summary') {
      update((message) => ({ ...message, summary: event.summary }));
      return;
    }

    /** Граф пайплайна: приходит целиком, до текста ответа. */
    if (event.type === 'pipeline') {
      pipeline = { nodes: event.nodes, edges: event.edges };
      flushPipeline();
      return;
    }

    /** Дерево вызовов: порядок исполнения от обработчика до сервера. */
    if (event.type === 'call-flow') {
      callFlow = {
        nodes: event.nodes,
        edges: event.edges,
        roots: event.roots,
        truncated: event.truncated,
        explanation: event.explanation,
      };
      flushPipeline();
      return;
    }

    if (event.type === 'stage') {
      process = withStage(process, event.note, event.verification);
      flush();
      return;
    }

    if (event.type === 'queries') {
      // Запросы уже показаны строкой стадии «Ищу: …» — отдельного вида не надо.
      return;
    }

    if (event.type === 'hits') {
      const hits: Hit[] = event.hits;
      process = pushLine(process, {
        kind: 'search',
        query: event.query,
        scanned: event.scanned,
        hits,
      });
      flush();
      return;
    }

    if (event.type === 'reading') {
      update((message) => ({
        ...message,
        answerGraph: recordResearchGraph(message.answerGraph, event),
      }));
      process = pushLine(process, {
        kind: 'reading',
        paths: [event.path],
        chars: event.chars,
        unavailable:
          event.source.state === 'missing' || event.source.state === 'unreadable'
            ? [event.path]
            : [],
      });
      flush();
      return;
    }

    if (event.type === 'missing') {
      const items: MissingItem[] = event.items;
      process = pushLine(process, { kind: 'missing', round: event.round, items });
      flush();
      return;
    }

    if (event.type === 'shape') {
      const note =
        event.kind === 'sections' ? `Отвечаю по разделам${event.why ? `: ${event.why}` : ''}` : '';
      if (note) {
        process = pushLine(process, { kind: 'shape', note });
        flush();
      }
      return;
    }

    if (event.type === 'section' && event.phase === 'start') {
      if (!sections.some((section) => section.index === event.index)) {
        sections.push({
          index: event.index,
          title: event.title,
          summary: '',
          body: '',
          writing: true,
        });
      }
      process = withStage(process, `Раздел: ${event.title}`);
      flush();
      return;
    }

    if (event.type === 'error') {
      state = 'failed';
      settle(true);
      commit({ streaming: false, error: event.message });
      update((message) => withRunState(message, 'failed'));
      return;
    }

    if (event.type === 'done') {
      if (scope && !receivedWorld)
        throw new Error('Сервис не подтвердил область поиска и источники ответа.');
      receivedDone = true;
      state = 'completed';
      if (!scope) void loadDocumentation(true);
      const usage: ChatUsage = event.usage;
      process = { ...process, usage };
      settle(false);
      const verification = readVerification(event.verification);
      if (verification) {
        // Пока идёт проверка, виден её текущий шаг. Журнал готового ответа хранится в отчёте.
        process.lines = process.lines.filter((line) => line.kind !== 'stage' || !line.verification);
      }
      commit({
        sources: event.sources,
        verification,
        streaming: false,
        ...(scope ? { truncatedSources: event.truncated } : {}),
      });
      update((message) =>
        withRunState(checkedResearch(message, usage.sourceChecks ?? []), 'completed'),
      );
    }
  };

  return runChat(question, history, handle, signal, mode, parent, scope, continuationRead)
    .catch((error: unknown) => {
      if (receivedDone) return;
      if (signal.aborted) {
        state = 'cancelled';
        settle(false);
        commit({
          streaming: false,
          ...(scope ? { error: 'Поиск остановлен. Сохранён частичный результат.' } : {}),
        });
        update((message) => withRunState(message, 'cancelled'));
        return;
      }
      const message = error instanceof Error ? error.message : 'Неизвестная ошибка';
      state = 'failed';
      settle(true);
      commit({ streaming: false, error: message });
      update((turn) => withRunState(turn, 'failed'));
    })
    .finally(() => {
      if (!isTerminal(state)) {
        settle(!signal.aborted);
        commit({
          streaming: false,
          error: signal.aborted
            ? scope
              ? 'Поиск остановлен. Сохранён частичный результат.'
              : undefined
            : 'Соединение прервано до завершения ответа. Можно задать вопрос ещё раз.',
        });
        update((message) => withRunState(message, signal.aborted ? 'cancelled' : 'failed'));
      }
      if (timer !== undefined) clearTimeout(timer);
    });
}
