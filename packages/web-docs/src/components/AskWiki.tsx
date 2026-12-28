import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { streamChatAnswer } from '../ask/answerStream';
import { planTask } from '../ask/api';
import { controlRun, type RunAction, type RunCredentials } from '../ask/chat';
import { historyOf, withRunState } from '../ask/lifecycle';
import { planContext, withPlanHistory } from '../ask/planConversation';
import { applyPlanEvent, knownTargets } from '../ask/planStream';
import { chatActions, registerChatDisposer, type ChatSession } from '../ask/sessions';
import type { ChatTurn } from '../ask/turn';
import type { ContinuationRead } from '../ask/verification';
import type { World } from '../world/api';
import { SearchScope } from '../world/WorldContext';

import { Bubble, chatModeOf, Intro, MODE_PLACEHOLDERS, type Mode } from './AskParts';
import { CustomSelect } from './CustomSelect';
import { RunControls } from './RunControls';

/** Поле ввода растёт под текст до этого предела, дальше прокручивается. */
const MAX_INPUT_HEIGHT = 160;

export function AskWiki({
  chat,
  active = true,
  world,
}: {
  chat: ChatSession;
  active?: boolean;
  world?: World;
}) {
  const navigate = useNavigate();
  const mode = chat.mode;
  const { scope, targetGalaxy } = chat.world ?? { scope: 'all' as const };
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
  const remote = !pending && !!messages.at(-1)?.streaming;
  const currentState = messages.at(-1)?.run?.state;

  useEffect(() => {
    if (pending || !queuedFocus) return;
    setQueuedFocus(undefined);
    queuedFocusRef.current = false;
    void send(queuedFocus.question, queuedFocus.parent);
  }, [pending, queuedFocus]);

  useEffect(() => {
    const dispose = (): void => {
      pendingRef.current = false;
      queuedFocusRef.current = false;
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
    if (!active || world) return;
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
  }, [active, world]);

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
    if (!pendingRef.current) return;
    chatActions.updateMessages(chat.id, (thread) => {
      const last = thread[thread.length - 1];
      if (!last) return thread;

      return [...thread.slice(0, -1), update(last)];
    });
  }

  async function streamAnswer(
    question: string,
    history: { role: 'user' | 'assistant'; content: string }[],
    controller: AbortController,
    parent?: RunCredentials,
    continuationRead?: ContinuationRead[],
  ): Promise<void> {
    try {
      await streamChatAnswer({
        question,
        history,
        parent,
        continuationRead,
        signal: controller.signal,
        mode: chatModeOf(mode === 'plan' ? 'ask' : mode),
        scope: world ? scope : undefined,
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

  async function streamPlan(task: string, controller: AbortController) {
    try {
      await planTask(
        task,
        (event) => updateLast((turn) => applyPlanEvent(turn, event)),
        controller.signal,
        world
          ? {
              scope,
              targetGalaxy,
              universe: world.universe,
              galaxies: world.galaxies.map((item) => item.galaxyName),
              targets: knownTargets(messages),
              context: planContext(messages),
            }
          : undefined,
      );
    } catch (error) {
      const message = controller.signal.aborted
        ? 'Планирование остановлено.'
        : error instanceof Error
          ? error.message
          : 'Не удалось собрать план.';
      updateLast((turn) => applyPlanEvent(turn, { type: 'error', message }));
    }
  }

  async function send(
    question: string,
    parent?: RunCredentials,
    continuationRead?: ContinuationRead[],
    keepDraft = false,
  ): Promise<void> {
    if (pendingRef.current || remote) return;
    if (world && !chat.world) chatActions.setWorld(chat.id, { scope });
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
        streaming: true,
        ...(mode !== 'plan' && !world
          ? { questions: { items: [], selectedIds: [], revision: -1, accepting: true } }
          : {}),
      },
    ]);
    if (!keepDraft) setDraft('');
    const controller = new AbortController();
    abortRef.current = controller;
    setPending(true);
    setOpenProcess(mode === 'plan' ? messages.length + 1 : null);

    try {
      if (!(await chatActions.prepare(chat.id))) return;
      if (controller.signal.aborted) throw new Error('Остановлено.');
      if (mode === 'plan') {
        await streamPlan(world ? question : withPlanHistory(question, messages), controller);
      } else {
        await streamAnswer(question, history, controller, parent, continuationRead);
      }
    } catch (error) {
      const text = error instanceof Error ? error.message : 'Неизвестная ошибка';
      updateLast((message) => ({ ...message, streaming: false, error: text }));
    } finally {
      abortRef.current = null;
      chatActions.finish(chat.id);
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
        ].filter((item) => !world || item.value === 'ask' || item.value === 'plan')}
      />
      {world && (
        <>
          <div className="world-options">
            <SearchScope
              world={world}
              scope={scope}
              disabled={messages.length > 0}
              onChange={(next) => chatActions.setWorld(chat.id, { ...chat.world, scope: next })}
            />
          </div>
          <p className="ask__intro">
            {mode === 'plan'
              ? scope === 'all' && !targetGalaxy
                ? 'Планировщик сам выберет галактики по задаче. Для более точного выбора можно указать их имена в сообщении.'
                : 'План правок для галактики «' +
                  (targetGalaxy || (scope !== 'all' && scope.galaxyName)) +
                  '».'
              : 'Вики ответит по документации выбранных галактик и покажет источники.'}
            {messages.length > 0 && ' Чтобы изменить выбор, создайте новый чат.'}
          </p>
        </>
      )}
      {!world && messages.length === 0 ? (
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
            question={
              messages[index - 1]?.role === 'user' ? messages[index - 1]?.content : undefined
            }
            processOpen={openProcess === index}
            onToggleProcess={() => toggleProcess(index)}
            actionsDisabled={pending || remote}
            onRefine={
              mode === 'plan'
                ? undefined
                : (question, parent, read) => void send(question, parent, read, true)
            }
            onFocusRefine={focusRefine}
          />
        ))}
        {pending && mode === 'plan' ? <p className="ask__pending">Составляю план…</p> : null}
        {world && pending && mode !== 'plan' && !messages.at(-1)?.content && (
          <p className="ask__pending" role="status">
            {messages.at(-1)?.worldResult ? 'Готовлю ответ…' : 'Ищу материалы в документации…'}
          </p>
        )}
        {remote && (
          <p className="ask__pending" role="status">
            Работа продолжается в другом окне. Обновления появятся здесь.
          </p>
        )}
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
          disabled={pending || remote}
          rows={1}
          maxLength={120_000}
          style={{ maxHeight: MAX_INPUT_HEIGHT, resize: 'none', minHeight: '100px' }}
        />
        {pending ? (
          mode === 'plan' || world ? (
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
          <button type="submit" disabled={draft.trim().length === 0 || remote}>
            {mode === 'plan' ? 'Составить план' : 'Спросить'}
          </button>
        )}
      </form>
    </section>
  );
}
