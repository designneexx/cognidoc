import { useState } from 'react';
import { Link, NavLink, useLocation, useNavigate } from 'react-router-dom';
import { MODE_LABELS, MODES, type Mode } from '../ask/modes';
import { chatActions, getChats, useChats, type ChatSession } from '../ask/sessions';
import './ChatSidebar.css';

function ChatEntry({ chat, active }: { chat: ChatSession; active: boolean }) {
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const state = chat.messages.at(-1)?.run?.state;
  return (
    <li className={`chat-sidebar__item${active ? ' chat-sidebar__item--active' : ''}`}>
      <Link
        to={`/ask/${encodeURIComponent(chat.id)}`}
        onClick={() => chatActions.select(chat.id)}
        aria-current={active ? 'page' : undefined}
        title={chat.title}
        className="chat-sidebar__link"
      >
        <span className="chat-sidebar__title">{chat.title}</span>
        {state === 'running' || state === 'paused' ? (
          <span className="chat-sidebar__state">
            {state === 'paused' ? 'На паузе' : 'Отвечает…'}
          </span>
        ) : null}
      </Link>
      <div className="chat-sidebar__actions">
        <button
          type="button"
          aria-label={`${chat.pinned ? 'Открепить' : 'Закрепить'} чат «${chat.title}»`}
          title={chat.pinned ? 'Открепить' : 'Закрепить'}
          aria-pressed={chat.pinned}
          onClick={() => chatActions.togglePin(chat.id)}
        >
          {chat.pinned ? '◆' : '◇'}
        </button>
        <button
          type="button"
          aria-label={`Удалить чат «${chat.title}»`}
          title="Удалить чат"
          onClick={() => {
            chatActions.remove(chat.id);
            if (pathname !== '/visualization')
              navigate(`/ask/${encodeURIComponent(getChats().activeId)}`, { replace: true });
          }}
        >
          ×
        </button>
      </div>
    </li>
  );
}

/** Независимые разговоры сгруппированы по режиму, закреплённые идут первыми. */
export function Sidebar() {
  const { chats, activeId, error } = useChats();
  const { pathname } = useLocation();
  const [newMode, setNewMode] = useState<Mode>('ask');
  const navigate = useNavigate();
  return (
    <nav className="sidebar chat-sidebar" aria-label="Чаты">
      <NavLink to="/visualization" className="chat-sidebar__visualization">
        <svg
          width="19"
          height="19"
          viewBox="0 0 24 24"
          aria-hidden="true"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.7"
        >
          <path d="M10 6 5 16m9-10 5 10M8 19h8M6 17l6-4 6 4M12 8v5" />
          <circle cx="12" cy="5" r="3" />
          <circle cx="5" cy="19" r="3" />
          <circle cx="19" cy="19" r="3" />
        </svg>
        Визуализация
      </NavLink>
      <div className="chat-sidebar__header">
        <h2>Чаты</h2>
      </div>
      <div className="chat-sidebar__new">
        <label htmlFor="new-chat-mode">Режим нового чата</label>
        <select
          id="new-chat-mode"
          value={newMode}
          onChange={(event) => setNewMode(event.target.value as Mode)}
        >
          {MODES.map((mode) => (
            <option key={mode} value={mode}>
              {MODE_LABELS[mode]}
            </option>
          ))}
        </select>
        <button
          type="button"
          className="chat-sidebar__create"
          onClick={() => {
            const id = chatActions.create(newMode);
            navigate(`/ask/${encodeURIComponent(id)}`);
          }}
        >
          ＋ Новый чат
        </button>
      </div>
      {error ? (
        <div className="chat-sidebar__error" role="alert">
          <p>{error}</p>
          <button type="button" onClick={chatActions.retrySave}>
            Повторить сохранение
          </button>
        </div>
      ) : null}
      {MODES.map((mode) => {
        const conversations = chats.filter((chat) => chat.mode === mode);
        if (!conversations.length) return null;
        return (
          <section className="chat-sidebar__group" key={mode} aria-label={MODE_LABELS[mode]}>
            <h3>{MODE_LABELS[mode]}</h3>
            <ul>
              {conversations.map((chat) => (
                <ChatEntry
                  key={chat.id}
                  chat={chat}
                  active={pathname !== '/visualization' && chat.id === activeId}
                />
              ))}
            </ul>
          </section>
        );
      })}
      <p className="chat-sidebar__hint">История сохраняется в этом браузере.</p>
    </nav>
  );
}
