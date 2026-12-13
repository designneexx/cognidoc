import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { streamChatAnswer } from '../ask/answerStream';
import { planTask, type PlanEvent } from '../ask/api';
import { controlRun, type RunAction, type RunCredentials } from '../ask/chat';
import { historyOf, withRunState } from '../ask/lifecycle';
import { withPlanHistory } from '../ask/planConversation';
import { pushLine, withStage } from '../ask/process';
import { chatActions, registerChatDisposer, type ChatSession } from '../ask/sessions';
import type { ChatTurn, PlanDraft, Process } from '../ask/turn';

import { Bubble, chatModeOf, Intro, MODE_PLACEHOLDERS, type Mode } from './AskParts';
import { CustomSelect } from './CustomSelect';
import { RunControls } from './RunControls';

/** Поле ввода растёт под текст до этого предела, дальше прокручивается. */
const MAX_INPUT_HEIGHT = 160;

export function AskWiki({ chat, active = true }: { chat: ChatSession; active?: boolean }) {
  const navigate = useNavigate();
  const mode = chat.mode;
  const [suggestions, setSuggestions] = useState<string[]>([]);
  const [queuedFocus, setQueuedFocus] = useState<{ question: string; parent: RunCredentials }>();
  const queuedFocusRef = useRef(false);
  const draft = chat.draft;
  const setDraft = (value: string): void => chatActions.setDraft(chat.id, value);
  const [pending, setPending] = useState(false);
  const [controlPending, setControlPending] = useState(false);
  const [controlError, setControlError] = useState('');
  const [openProcess, setOpenProcess] = useState<number | null>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  const activeRun = useRef<RunCredentials | undefined>(undefined);
  const controlInFlight = useRef<RunCredentials | undefined>(undefined);
  const pendingRef = useRef(false);
  const messages = chat.messages;
  const currentState = messages.at(-1)?.run?.state;

  useEffect(() => {
    if (pending || !queuedFocus) return;
    setQueuedFocus(undefined);
    queuedFocusRef.current = false;
    void send(queuedFocus.question, queuedFocus.parent);
  }, [pending, queuedFocus]);

  useEffect(() => {
    const dispose = (): void => {
      const run = activeRun.current;
      activeRun.current = undefined;
      if (run) void controlRun(run, 'stop').catch(() => undefined);
      abortRef.current?.abort();
    };
    const unregister = registerChatDisposer(chat.id, dispose);
    return () => {
      unregister();
      dispose();
    };
  }, [chat.id]);

  useEffect(() => {
    if (!active) return;
    let listening = true;

    void fetch('/api/suggestions')
      .then((response) => (response.ok ? response.json() : undefined))
      .then((data: unknown) => {
        if (
          listening &&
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
      listening = false;
    };
  }, [active]);

  useLayoutEffect(() => {
    const input = inputRef.current;

    if (!input) return;

    input.style.height = 'auto';
    const height = Math.min(input.scrollHeight, MAX_INPUT_HEIGHT);
    input.style.height = `${height}px`;
    input.style.overflowY = input.scrollHeight > MAX_INPUT_HEIGHT ? 'auto' : 'hidden';
  }, [draft, active]);

  /** Правка последней реплики ассистента: поток дописывает её на месте. */
  function updateLast(update: (message: ChatTurn) => ChatTurn): void {
    chatActions.updateMessages(chat.id, (thread) => {
      const last = thread[thread.length - 1];
      if (!last) return thread;

      return [...thread.slice(0, -1), update(last)];
    });
  }

  async function streamAnswer(
    question: string,
    history: { role: 'user' | 'assistant'; content: string }[],
    parent?: RunCredentials,
  ): Promise<void> {
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      await streamChatAnswer({
        question,
        history,
        parent,
        signal: controller.signal,
        mode: chatModeOf(mode === 'plan' ? 'ask' : mode),
        update: updateLast,
        onRun: (run) => {
          activeRun.current = run;
          if (controller.signal.aborted) void controlRun(run, 'stop').catch(() => undefined);
        },
      });
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
    }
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

  async function send(question: string, parent?: RunCredentials): Promise<void> {
    if (pendingRef.current) return;
    pendingRef.current = true;
    activeRun.current = undefined;
    controlInFlight.current = undefined;
    setControlPending(false);
    setControlError('');
    const history = historyOf(messages);

    chatActions.updateMessages(chat.id, (current) => [
      ...current,
      { role: 'user', content: question },
      {
        role: 'assistant',
        content: '',
        ...(mode !== 'plan'
          ? { questions: { items: [], selectedIds: [], revision: -1, accepting: true } }
          : {}),
      },
    ]);
    setDraft('');
    setPending(true);
    setOpenProcess(messages.length + 1);

    try {
      if (mode === 'plan') {
        await streamPlan(withPlanHistory(question, messages));
      } else {
        await streamAnswer(question, history, parent);
      }
    } catch (error) {
      const text = error instanceof Error ? error.message : 'Неизвестная ошибка';
      updateLast((message) => ({ ...message, streaming: false, error: text }));
    } finally {
      abortRef.current = null;
      setPending(false);
      pendingRef.current = false;
      activeRun.current = undefined;
    }
  }

  function onSubmit(event: FormEvent): void {
    event.preventDefault();
    const question = draft.trim();

    if (question && !pending) void send(question);
  }

  async function control(action: RunAction): Promise<void> {
    if (controlInFlight.current) return;
    const run = activeRun.current;
    if (!run) {
      if (action === 'stop') abortRef.current?.abort();
      return;
    }
    controlInFlight.current = run;
    setControlPending(true);
    setControlError('');
    try {
      const state = await controlRun(run, action, abortRef.current ?? undefined);
      // SSE может завершить run раньше, чем вернётся HTTP-подтверждение.
      if (state && state !== 'completed')
        updateLast((message) =>
          message.run?.runId === run.runId ? withRunState(message, state) : message,
        );
    } catch (error) {
      if (activeRun.current?.runId === run.runId)
        setControlError(error instanceof Error ? error.message : 'Не удалось изменить состояние');
    } finally {
      if (controlInFlight.current === run) {
        controlInFlight.current = undefined;
        setControlPending(false);
      }
    }
  }

  function toggleProcess(index: number): void {
    setOpenProcess((current) => (current === index ? null : index));
  }

  function focusRefine(question: string, parent: RunCredentials): void {
    if (!pendingRef.current) {
      void send(question, parent);
      return;
    }
    if (queuedFocusRef.current)
      throw new Error(
        'Уточнение уже ожидает завершения ответа. Сохраните следующий вопрос до его запуска.',
      );
    queuedFocusRef.current = true;
    setQueuedFocus({ question, parent });
  }

  if (!active) return null;

  return (
    <section className="ask">
      <h1>{chat.title}</h1>
      <label htmlFor="ask-mode">Режим:</label>{' '}
      <CustomSelect
        id="ask-mode"
        value={mode}
        onChange={(value) => {
          const id = chatActions.switchMode(value as Mode);
          navigate(`/ask/${encodeURIComponent(id)}`);
        }}
        options={[
          { value: 'ask', label: 'Спроси Вики' },
          { value: 'reasoning', label: 'Рассуждения' },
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
            key={`${mode}:${index}`}
            message={message}
            showAnswerGraph={mode !== 'plan'}
            processOpen={openProcess === index}
            onToggleProcess={() => toggleProcess(index)}
            actionsDisabled={pending}
            onRefine={(question, parent) => void send(question, parent)}
            onFocusRefine={focusRefine}
          />
        ))}
        {pending && mode === 'plan' ? <p className="ask__pending">Составляю план…</p> : null}
        {controlError ? <p role="alert">{controlError}</p> : null}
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
          maxLength={120_000}
          style={{ maxHeight: MAX_INPUT_HEIGHT, resize: 'none', minHeight: '100px' }}
        />
        {pending ? (
          mode === 'plan' ? (
            <button type="button" onClick={() => abortRef.current?.abort()}>
              Остановить
            </button>
          ) : (
            <RunControls
              state={currentState}
              ready={!!activeRun.current}
              busy={controlPending}
              onControl={(action) => void control(action)}
            />
          )
        ) : (
          <button type="submit" disabled={draft.trim().length === 0}>
            {mode === 'plan' ? 'Составить план' : 'Спросить'}
          </button>
        )}
      </form>
    </section>
  );
}
