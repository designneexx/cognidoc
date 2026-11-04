import { useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { askWiki, planTask, type ChatMessage, type PlanResult } from '../ask/api';
import { findPage, routeOf } from '../docs/doc';
import { MarkdownView } from './MarkdownView';

const EXAMPLES = [
  'С чего начать чтение этого проекта?',
  'Как система защищается от того, что модель выдумает факт?',
  'Что произойдёт, если разбор одного файла провалится?',
];

const MAX_INPUT_HEIGHT = 160;

type Mode = 'ask' | 'plan';

/** Источники кликабельны: ответ без возможности проверить его — половина ответа. */
function Sources({ paths }: { paths: readonly string[] }) {
  if (paths.length === 0) return null;

  return (
    <p className="ask__sources">
      {paths.map((path) => (
        <Link key={path} to={routeOf(path)} className="ask__source" title={path}>
          {findPage(path)?.name ?? path}
        </Link>
      ))}
    </p>
  );
}

function Plan({ plan }: { plan: PlanResult }) {
  return (
    <div>
      <h3>Операции</h3>
      {plan.operations.length === 0 ? (
        <p>План не содержит операций.</p>
      ) : (
        <ol>
          {plan.operations.map((operation, index) => (
            <li key={index}>
              <strong>{operation.op}</strong>: <code>{operation.target}</code>
              {operation.reason ? ` — ${operation.reason}` : null}
            </li>
          ))}
        </ol>
      )}
      <p>
        Идентификатор плана: <code>{plan.id}</code>
      </p>
      <p>
        Адрес полного плана: <code>{plan.url}</code>
      </p>
      <p>План хранится в памяти сервиса и исчезнет после его перезапуска.</p>
    </div>
  );
}

function Bubble({ message }: { message: ChatMessage }) {
  return (
    <div className={`ask__turn ask__turn--${message.role}`}>
      <MarkdownView markdown={message.content} />
      {message.plan ? <Plan plan={message.plan} /> : null}
      <Sources paths={message.sources ?? []} />
    </div>
  );
}

function Intro({ onPick, pending }: { onPick: (question: string) => void; pending: boolean }) {
  return (
    <div className="ask__intro">
      <p>Вики отвечает только по сгенерированному представлению проекта и ссылается на страницы.</p>
      <ul className="ask__examples">
        {EXAMPLES.map((example) => (
          <li key={example}>
            <button type="button" disabled={pending} onClick={() => onPick(example)}>
              {example}
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function AskWiki() {
  const [mode, setMode] = useState<Mode>('ask');
  const [threads, setThreads] = useState<Record<Mode, ChatMessage[]>>({ ask: [], plan: [] });
  const [draft, setDraft] = useState('');
  const [pending, setPending] = useState(false);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const messages = threads[mode];

  useLayoutEffect(() => {
    const input = inputRef.current;

    if (!input) return;

    input.style.height = 'auto';
    const height = Math.min(input.scrollHeight, MAX_INPUT_HEIGHT);
    input.style.height = `${height}px`;
    input.style.overflowY = input.scrollHeight > MAX_INPUT_HEIGHT ? 'auto' : 'hidden';
  }, [draft]);

  async function send(question: string): Promise<void> {
    if (pending) return;

    const asked: ChatMessage[] = [...messages, { role: 'user', content: question }];

    setThreads((current) => ({ ...current, [mode]: asked }));
    setDraft('');
    setPending(true);

    try {
      let reply: ChatMessage;

      if (mode === 'plan') {
        const plan = await planTask(question);
        reply = { role: 'assistant', content: plan.summary, plan };
      } else {
        const result = await askWiki(question, messages);
        reply = { role: 'assistant', content: result.answer, sources: result.sources };
      }

      setThreads((current) => ({ ...current, [mode]: [...asked, reply] }));
    } catch (error) {
      const text = error instanceof Error ? error.message : 'Неизвестная ошибка';
      setThreads((current) => ({
        ...current,
        [mode]: [...asked, { role: 'assistant', content: `⚠️ ${text}` }],
      }));
    } finally {
      setPending(false);
    }
  }

  function onSubmit(event: FormEvent): void {
    event.preventDefault();
    const question = draft.trim();

    if (question && !pending) void send(question);
  }

  return (
    <section className="ask">
      <h1>{mode === 'ask' ? 'Спроси Вики' : 'Планировщик'}</h1>

      <label>
        Режим:{' '}
        <select
          value={mode}
          disabled={pending}
          onChange={(event) => {
            setMode(event.target.value as Mode);
            setDraft('');
          }}
        >
          <option value="ask">Спроси Вики</option>
          <option value="plan">Планировщик</option>
        </select>
      </label>

      {messages.length === 0 ? (
        mode === 'ask' ? (
          <Intro onPick={(example) => void send(example)} pending={pending} />
        ) : (
          <p className="ask__intro">Опишите задачу, чтобы получить предлагаемый план изменений.</p>
        )
      ) : null}

      <div className="ask__thread">
        {messages.map((message, index) => (
          <Bubble key={index} message={message} />
        ))}
        {pending ? (
          <p className="ask__pending">
            {mode === 'ask' ? 'Вики ищет нужные страницы…' : 'Планировщик составляет план…'}
          </p>
        ) : null}
      </div>

      <form className="ask__form" onSubmit={onSubmit}>
        <textarea
          ref={inputRef}
          className="ask__input"
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          placeholder={mode === 'ask' ? 'Вопрос о проекте' : 'Задача для планировщика'}
          aria-label={mode === 'ask' ? 'Вопрос о проекте' : 'Задача для планировщика'}
          disabled={pending}
          rows={1}
          style={{ maxHeight: MAX_INPUT_HEIGHT, resize: 'none', minHeight: '100px' }}
        />
        <button type="submit" disabled={pending || draft.trim().length === 0}>
          {mode === 'ask' ? 'Спросить' : 'Составить план'}
        </button>
      </form>
    </section>
  );
}
