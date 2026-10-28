import { useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { askWiki, type ChatMessage } from '../ask/api';
import { routeOf } from '../docs/links';
import { findPage } from '../docs/source';
import { MarkdownView } from './MarkdownView';

const EXAMPLES = [
  'С чего начать чтение этого проекта?',
  'Как система защищается от того, что модель выдумает факт?',
  'Что произойдёт, если разбор одного файла провалится?',
];

/** Источники кликабельны: ответ без возможности проверить его — половина ответа. */
function Sources({ paths }: { paths: readonly string[] }) {
  if (paths.length === 0) return null;

  return (
    <p className="ask__sources">
      {paths.map((path) => (
        <Link key={path} to={routeOf(path)} className="ask__source" title={path}>
          {findPage(path)?.title ?? path}
        </Link>
      ))}
    </p>
  );
}

function Bubble({ message }: { message: ChatMessage }) {
  return (
    <div className={`ask__turn ask__turn--${message.role}`}>
      <MarkdownView markdown={message.content} fromPage="index.md" />
      <Sources paths={message.sources ?? []} />
    </div>
  );
}

function Intro({ onPick }: { onPick: (question: string) => void }) {
  return (
    <div className="ask__intro">
      <p>Вики отвечает только по сгенерированному представлению проекта и ссылается на страницы.</p>
      <ul className="ask__examples">
        {EXAMPLES.map((example) => (
          <li key={example}>
            <button type="button" onClick={() => onPick(example)}>
              {example}
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function AskWiki() {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [draft, setDraft] = useState('');
  const [pending, setPending] = useState(false);

  async function send(question: string): Promise<void> {
    const asked: ChatMessage[] = [...messages, { role: 'user', content: question }];

    setMessages(asked);
    setDraft('');
    setPending(true);

    try {
      const result = await askWiki(question, messages);
      setMessages([...asked, { role: 'assistant', content: result.answer, sources: result.sources }]);
    } catch (error) {
      const text = error instanceof Error ? error.message : 'Неизвестная ошибка';
      setMessages([...asked, { role: 'assistant', content: `⚠️ ${text}` }]);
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
      <h1>Спроси Вики</h1>

      {messages.length === 0 ? <Intro onPick={(example) => void send(example)} /> : null}

      <div className="ask__thread">
        {messages.map((message, index) => (
          <Bubble key={index} message={message} />
        ))}
        {pending ? <p className="ask__pending">Вики ищет нужные страницы…</p> : null}
      </div>

      <form className="ask__form" onSubmit={onSubmit}>
        <input
          className="ask__input"
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          placeholder="Вопрос о проекте"
          disabled={pending}
        />
        <button type="submit" disabled={pending || draft.trim().length === 0}>
          Спросить
        </button>
      </form>
    </section>
  );
}
