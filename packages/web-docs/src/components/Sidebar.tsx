import { useState } from 'react';
import { Link, NavLink, useLocation, useNavigate } from 'react-router-dom';
import { MODE_LABELS, MODES, type Mode } from '../ask/modes';
import { chatActions, getChats, useChats, type ChatSession } from '../ask/sessions';
import { galaxyAtPath, galaxyLink, visualizationLink, type World } from '../world/api';
import './ChatSidebar.css';

function ChatEntry({ chat, active }: { chat: ChatSession; active: boolean }) {
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const last = chat.messages.at(-1);
  const state = last?.run?.state;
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
        {chat.world && (
          <span className="chat-sidebar__state">
            {chat.world.scope === 'all' ? 'Вся вселенная' : chat.world.scope.galaxyName}
            {chat.world.targetGalaxy && ' · правки в ' + chat.world.targetGalaxy}
          </span>
        )}
        {state === 'running' || state === 'paused' || last?.streaming ? (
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
          disabled={!!last?.streaming}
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
            if (pathname.startsWith('/ask/'))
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
export function Sidebar({ world }: { world?: World }) {
  const { chats, activeId, error, importable, importing } = useChats();
  const { pathname, search } = useLocation();
  const query = new URLSearchParams(search);
  const galaxy =
    world &&
    (galaxyAtPath(world, pathname)?.galaxyName || query.get('galaxy') || query.get('galaxyName'));
  const [newMode, setNewMode] = useState<Mode>('ask');
  const navigate = useNavigate();
  return (
    <nav className="sidebar chat-sidebar" aria-label="Чаты">
      <NavLink to={world ? '/' : '/visualization'} end className="chat-sidebar__visualization">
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
        {world ? 'Мировая вселенная' : 'Визуализация'}
      </NavLink>
      {world && (
        <NavLink
          className="chat-sidebar__visualization"
          to={visualizationLink(galaxy || undefined)}
        >
          <svg
            width="19"
            height="19"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.65"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="m12 2 9 5v10l-9 5-9-5V7z M3 7l9 5 9-5 M12 12v10 M7.5 4.5l9 5" />
          </svg>
          Визуализация вселенной
        </NavLink>
      )}
      <NavLink
        className="chat-sidebar__visualization"
        to={galaxy ? '/anomalies?galaxy=' + encodeURIComponent(galaxy) : '/anomalies'}
      >
        <svg
          width="19"
          height="19"
          viewBox="0 0 24 24"
          aria-hidden="true"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.7"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M2 12h5l3-9 4 18 3-9h5" />
        </svg>
        Аномалии
      </NavLink>
      {world && (
        <div className="world-nav">
          {world.galaxies.map(({ galaxyName }) => (
            <NavLink to={galaxyLink(galaxyName)} key={galaxyName}>
              {galaxyName}
            </NavLink>
          ))}
        </div>
      )}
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
          {MODES.filter((mode) => !world || mode === 'ask' || mode === 'plan').map((mode) => (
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
      {importable ? (
        <div className="chat-sidebar__error">
          <p>Прежних чатов в браузере · {importable}. Ранее сохранённые копии останутся здесь.</p>
          <button type="button" disabled={importing} onClick={chatActions.importLegacy}>
            {importing ? 'Переношу историю…' : 'Перенести прежние чаты в PostgreSQL'}
          </button>
        </div>
      ) : null}
      {error ? (
        <div className="chat-sidebar__error" role="alert">
          <p>{error}</p>
          <button type="button" onClick={chatActions.retrySave}>
            Повторить синхронизацию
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
                  active={
                    pathname !== '/anomalies' &&
                    (world ? pathname.startsWith('/ask/') : pathname !== '/visualization') &&
                    chat.id === activeId
                  }
                />
              ))}
            </ul>
          </section>
        );
      })}
      <p className="chat-sidebar__hint">История синхронизируется с VS Code через Cognidoc.</p>
    </nav>
  );
}
