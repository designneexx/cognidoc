import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { planTask, type PlanEvent } from '../ask/api';
import { runChat, type ChatEvent, type ChatUsage, type Hit, type MissingItem } from '../ask/chat';
import type {
  AnswerCallFlow,
  AnswerPipeline,
  AnswerSection,
  ChatTurn,
  PlanDraft,
  ProcLine,
  Process,
} from '../ask/turn';

import { Bubble, Intro, MODE_LABELS, MODE_PLACEHOLDERS, type Mode } from './AskParts';
import { CustomSelect } from './CustomSelect';

/** Поле ввода растёт под текст до этого предела, дальше прокручивается. */
const MAX_INPUT_HEIGHT = 160;

/**
 * Как часто обновлять текст на экране.
 *
 * Поток приходит десятками кусков в секунду, и перерисовка markdown на каждый
 * кусок — это десятки полных разборов документа в секунду: браузер начинает
 * дёргаться ровно там, где должен выглядеть живым. Собираем дельты в буфер
 * и показываем раз в этот интервал; по завершении — точный финальный текст.
 */
const FLUSH_MS = 100;

type Thread = ChatTurn[];

function pushLine(process: Process, line: ProcLine): Process {
  // Одинаковые подряд идущие «читаю» сливаются в одну строку: иначе на разделе
  // из десяти единиц панель превращается в столбик из десяти одинаковых строк.
  const last = process.lines.at(-1);

  if (line.kind === 'reading' && last?.kind === 'reading') {
    const files = [...(last.files ?? [])];

    for (const file of line.files ?? []) {
      const at = files.findIndex((item) => item.path === file.path);

      if (at === -1) files.push(file);
      else files[at] = file;
    }

    const merged: ProcLine = {
      kind: 'reading',
      paths: [...new Set([...last.paths, ...line.paths])],
      chars: last.chars + line.chars,
      unavailable: [...new Set([...last.unavailable, ...line.unavailable])],
      ...(files.length > 0 ? { files } : {}),
    };

    return { ...process, lines: [...process.lines.slice(0, -1), merged] };
  }

  return { ...process, lines: [...process.lines, line] };
}

/** Стадии превращаются в одну строку «что происходит», а не в список. */
function withStage(process: Process, note: string): Process {
  const last = process.lines.at(-1);

  if (last?.kind === 'stage') {
    return {
      ...process,
      lines: [...process.lines.slice(0, -1), { kind: 'stage', note, done: false }],
    };
  }

  return { ...pushLine(process, { kind: 'stage', note, done: false }) };
}

export function AskWiki() {
  const [mode, setMode] = useState<Mode>('ask');
  const [suggestions, setSuggestions] = useState<string[]>([]);
  const [threads, setThreads] = useState<Record<Mode, Thread>>({ ask: [], plan: [], askShort: [] });
  const [draft, setDraft] = useState('');
  const [pending, setPending] = useState(false);
  const [openProcess, setOpenProcess] = useState<number | null>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  const messages = threads[mode];

  useEffect(() => {
    let active = true;

    void fetch('/api/suggestions')
      .then((response) => (response.ok ? response.json() : undefined))
      .then((data: unknown) => {
        if (
          active &&
          typeof data === 'object' &&
          data !== null &&
          'suggestions' in data &&
          Array.isArray(data.suggestions)
        ) {
          setSuggestions(
            data.suggestions.filter((item): item is string => typeof item === 'string'),
          );
        }
      })
      .catch(() => undefined);

    return () => {
      active = false;
    };
  }, []);

  useLayoutEffect(() => {
    const input = inputRef.current;

    if (!input) return;

    input.style.height = 'auto';
    const height = Math.min(input.scrollHeight, MAX_INPUT_HEIGHT);
    input.style.height = `${height}px`;
    input.style.overflowY = input.scrollHeight > MAX_INPUT_HEIGHT ? 'auto' : 'hidden';
  }, [draft]);

  /** Правка последней реплики ассистента: поток дописывает её на месте. */
  function updateLast(update: (message: ChatTurn) => ChatTurn): void {
    setThreads((current) => {
      const thread = current[mode];
      const last = thread[thread.length - 1];
      if (!last) return current;

      return { ...current, [mode]: [...thread.slice(0, -1), update(last)] };
    });
  }

  /**
   * Обновление последней реплики по событию потока.
   *
   * Текст приходит кусками, и каждый кусок — это перерисовка ленты. Поэтому
   * в состояние он попадает не сразу: буфер копится, `flush` сбрасывает его
   * в состояние, а остальное — только счётчики.
   */
  function streamAnswer(
    question: string,
    history: { role: 'user' | 'assistant'; content: string }[],
  ): Promise<void> {
    const controller = new AbortController();
    abortRef.current = controller;

    let text = '';
    let process: Process = { lines: [], working: true, error: false };
    let timer: ReturnType<typeof setTimeout> | undefined;
    /** Разделы ответа: суть и тело отдельно, см. `AnswerSection`. */
    const sections: AnswerSection[] = [];
    let pipeline: AnswerPipeline | undefined;
    /** Дерево вызовов: отдельно от графа, приходит своим событием. */
    let callFlow: AnswerCallFlow | undefined;

    /** Разделы меняются на месте: копия нужна, иначе React не увидит правку. */
    const flushSections = (): void => {
      updateLast((message) => ({
        ...message,
        process,
        sections: sections.map((section) => ({ ...section })),
      }));
    };

    const flushPipeline = (): void => {
      updateLast((message) => ({ ...message, process, pipeline, callFlow }));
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

      updateLast((message) => ({ ...message, content: text, process, streaming: true }));
    };

    const schedule = (): void => {
      if (timer !== undefined) return;

      timer = setTimeout(flush, FLUSH_MS);
    };

    /** Завершение: снимает «идёт» со всех стадий, а не только с общей строки. */
    const settle = (error: boolean): void => {
      process = {
        ...process,
        working: false,
        error,
        lines: process.lines.map((line) =>
          line.kind === 'stage' ? { ...line, done: true } : line,
        ),
      };
    };

    const commit = (extra: Partial<ChatTurn>): void => {
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;

      updateLast((message) => ({ ...message, content: text, process, ...extra }));
    };

    const handle = (event: ChatEvent): void => {
      if (event.type === 'delta') {
        text += event.text;
        schedule();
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
        updateLast((message) => ({ ...message, summary: event.summary }));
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
        process = withStage(process, event.note);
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
          event.kind === 'sections'
            ? `Отвечаю по разделам${event.why ? `: ${event.why}` : ''}`
            : '';
        if (note) {
          process = pushLine(process, { kind: 'shape', note });
          flush();
        }
        return;
      }

      if (event.type === 'section' && event.phase === 'start') {
        process = withStage(process, `Раздел: ${event.title}`);
        flush();
        return;
      }

      if (event.type === 'error') {
        text = text || `⚠️ ${event.message}`;
        settle(true);
        commit({ streaming: false });
        return;
      }

      if (event.type === 'done') {
        const usage: ChatUsage = event.usage;
        process = { ...process, usage };
        settle(false);
        commit({ sources: event.sources, streaming: false });
      }
    };

    return runChat(
      question,
      history,
      handle,
      controller.signal,
      mode === 'askShort' ? 'short' : 'full',
    )
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : 'Неизвестная ошибка';
        text = text || `⚠️ ${message}`;
        settle(true);
        commit({ streaming: false });
      })
      .finally(() => {
        if (timer !== undefined) clearTimeout(timer);
        abortRef.current = null;
      });
  }

  /**
   * План правки потоком.
   *
   * План собирается десятки секунд: отбор файлов, чтение исходников, один
   * длинный ответ модели. Ждать его целиком — значит смотреть на пустую
   * реплику; шаги приходят по одному, и читатель начинает читать раньше.
   *
   * Черновик живёт в `planDraft`, а не в `plan`: у него ещё нет ссылки
   * и операций, и делать их необязательными в готовом типе незачем.
   */
  function streamPlan(task: string): Promise<void> {
    const controller = new AbortController();
    abortRef.current = controller;

    let process: Process = { lines: [], working: true, error: false };
    let draft: PlanDraft = {
      summary: '',
      steps: [],
      edit: [],
      read: [],
      missing: [],
      files: [],
      writing: true,
    };

    const flush = (): void => {
      updateLast((message) => ({
        ...message,
        planDraft: {
          ...draft,
          steps: [...draft.steps],
          edit: [...draft.edit],
          read: [...draft.read],
          missing: [...draft.missing],
          files: [...draft.files],
        },
        process,
      }));
    };

    const settle = (error: boolean): void => {
      draft = { ...draft, writing: false };
      process = {
        ...process,
        working: false,
        error,
        lines: process.lines.map((line) =>
          line.kind === 'stage' ? { ...line, done: true } : line,
        ),
      };
    };

    const handle = (event: PlanEvent): void => {
      switch (event.type) {
        case 'stage':
          process = withStage(process, event.note);
          flush();
          return;

        case 'selection':
          draft = { ...draft, edit: event.edit, read: event.read, missing: event.missing };
          flush();
          return;

        case 'reading': {
          /**
           * Статус приходит с сервера; старые события без него трактуются как
           * «прочитан», а обрезка — как «частями». Одно поле `truncated` для
           * показа мало: файл мог быть целью правки, а мог быть недоступен.
           */
          const status = event.status ?? (event.truncated ? 'partial' : 'read');
          const content = event.content ?? (event.truncated ? 'partial' : 'full');
          const editable = event.editable ?? false;
          const report = { path: event.path, status, content, editable } as const;

          process = pushLine(process, {
            kind: 'reading',
            paths: [event.path],
            chars: event.chars,
            unavailable: status === 'missing' ? [event.path] : [],
            files: [report],
          });
          draft = {
            ...draft,
            files: [...draft.files.filter((item) => item.path !== event.path), report],
          };
          flush();
          return;
        }

        case 'summary':
          draft = { ...draft, summary: event.text };
          flush();
          return;

        case 'step':
          draft = { ...draft, steps: [...draft.steps, event.step] };
          flush();
          return;

        case 'error':
          /**
           * Ошибка после выданных шагов должна быть видна.
           *
           * Прежде при непустой сводке сообщение об ошибке отбрасывалось:
           * `draft.summary || …`. Читатель видел сводку и уже показанные шаги
           * и не знал, что план не собрался, — частичный результат выглядел
           * полным. Теперь причина дописывается в сводку.
           */
          draft = {
            ...draft,
            summary: draft.summary
              ? `${draft.summary}\n\n⚠️ ${event.message}`
              : `⚠️ ${event.message}`,
          };
          settle(true);
          flush();
          return;

        case 'done':
          settle(false);
          updateLast((message) => ({
            ...message,
            content: event.plan.summary,
            plan: { id: event.id, url: event.url, ...event.plan },
            planDraft: undefined,
            process,
          }));
          return;
      }
    };

    return planTask(task, handle, controller.signal)
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : 'Неизвестная ошибка';
        draft = { ...draft, summary: draft.summary || `⚠️ ${message}` };
        settle(true);
        flush();
      })
      .finally(() => {
        abortRef.current = null;
      });
  }

  async function send(question: string): Promise<void> {
    if (pending) return;

    const history = messages
      .filter((message) => message.content.trim().length > 0)
      .map((message) => ({ role: message.role, content: message.content }));

    setThreads((current) => ({
      ...current,
      [mode]: [
        ...current[mode],
        { role: 'user', content: question },
        { role: 'assistant', content: '' },
      ],
    }));
    setDraft('');
    setPending(true);
    setOpenProcess(threads[mode].length + 1);

    try {
      if (mode === 'plan') {
        await streamPlan(question);
      } else {
        await streamAnswer(question, history);
      }
    } catch (error) {
      const text = error instanceof Error ? error.message : 'Неизвестная ошибка';
      updateLast(() => ({ role: 'assistant', content: `⚠️ ${text}` }));
    } finally {
      abortRef.current = null;
      setPending(false);
    }
  }

  function onSubmit(event: FormEvent): void {
    event.preventDefault();
    const question = draft.trim();

    if (question && !pending) void send(question);
  }

  function stop(): void {
    abortRef.current?.abort();
    abortRef.current = null;
    setPending(false);
  }

  function toggleProcess(index: number): void {
    setOpenProcess((current) => (current === index ? null : index));
  }

  return (
    <section className="ask">
      <h1>{MODE_LABELS[mode]}</h1>
      <label htmlFor="ask-mode">Режим:</label>{' '}
      <CustomSelect
        id="ask-mode"
        value={mode}
        onChange={(value) => {
          setMode(value as Mode);
          setDraft('');
        }}
        options={[
          { value: 'ask', label: 'Спроси Вики' },
          { value: 'plan', label: 'Планировщик правок' },
          { value: 'askShort', label: 'Спроси Вики (коротко)' },
        ]}
      />
      {messages.length === 0 ? (
        <Intro
          mode={mode}
          onPick={(example) => void send(example)}
          pending={pending}
          examples={suggestions}
        />
      ) : null}
      <div className="ask__thread">
        {messages.map((message, index) => (
          <Bubble
            key={index}
            message={message}
            processOpen={openProcess === index}
            onToggleProcess={() => toggleProcess(index)}
          />
        ))}
        {pending && mode === 'plan' ? <p className="ask__pending">Составляю план…</p> : null}
      </div>
      <form className="ask__form" onSubmit={onSubmit}>
        <textarea
          ref={inputRef}
          className="ask__input"
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          placeholder={MODE_PLACEHOLDERS[mode]}
          aria-label={MODE_PLACEHOLDERS[mode]}
          disabled={pending}
          rows={1}
          style={{ maxHeight: MAX_INPUT_HEIGHT, resize: 'none', minHeight: '100px' }}
        />
        {pending ? (
          <button type="button" onClick={stop}>
            Остановить
          </button>
        ) : (
          <button type="submit" disabled={draft.trim().length === 0}>
            {mode === 'plan' ? 'Составить план' : 'Спросить'}
          </button>
        )}
      </form>
    </section>
  );
}
