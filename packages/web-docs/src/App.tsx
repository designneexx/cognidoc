import { useEffect, useState } from 'react';
import { BrowserRouter, useLocation, useNavigate } from 'react-router-dom';
import { chatActions, connectChats, useChats } from './ask/sessions';
import { Anomalies } from './components/Anomalies';
import { AskWiki } from './components/AskWiki';
import { DisplaySettings } from './components/DisplaySettings';
import { Sidebar } from './components/Sidebar';
import { Visualization } from './components/Visualization';
import { loadDocumentation, useDocumentation } from './docs/doc';
import { connectToRag, type World } from './world/api';
import { WorldView } from './world/WorldView';

const THEMES = [
  { value: 'github-dark', label: 'GitHub Dark' },
  { value: 'github-light', label: 'GitHub Light' },
  { value: 'vscode-dark', label: 'VS Code Dark+' },
  { value: 'vscode-light', label: 'VS Code Light+' },
  { value: 'one-dark', label: 'Atom One Dark' },
  { value: 'one-light', label: 'Atom One Light' },
  { value: 'solarized-dark', label: 'Solarized Dark' },
  { value: 'solarized-light', label: 'Solarized Light' },
] as const;

type Theme = (typeof THEMES)[number]['value'];

export function WikiRoutes({ world }: { world?: World }) {
  const { chats, activeId } = useChats();
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const visualize = !world && pathname === '/visualization';
  const anomalies = pathname === '/anomalies';
  const browse = world && !anomalies && pathname !== '/ask' && !pathname.startsWith('/ask/');
  const inChat = !visualize && !anomalies && !browse;
  const requested = pathname.startsWith('/ask/') ? pathname.slice('/ask/'.length) : undefined;
  const selected = chats.find((chat) => chat.id === requested)?.id ?? activeId;
  useEffect(() => {
    if (!inChat) return;
    chatActions.select(selected);
    if (pathname !== `/ask/${selected}`) navigate(`/ask/${selected}`, { replace: true });
  }, [selected, pathname, navigate, inChat]);
  // Контроллер потока остаётся смонтированным при переключении разговора.
  // Только активный чат рисует интерфейс. Удаление размонтирует контроллер.
  return (
    <>
      {chats.map((chat) => (
        <AskWiki key={chat.id} chat={chat} world={world} active={inChat && chat.id === selected} />
      ))}
      {visualize && <Visualization />}
      {anomalies && <Anomalies world={world} />}
      {browse && <WorldView world={world} />}
    </>
  );
}

function Layout() {
  const doc = useDocumentation();
  const [world, setWorld] = useState<World | null>();
  const [connectionError, setConnectionError] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  const [theme, setTheme] = useState<Theme>(() => {
    if (typeof window === 'undefined') return 'github-dark';
    const saved = window.localStorage.getItem('web-docs-theme');
    return THEMES.some(({ value }) => value === saved) ? (saved as Theme) : 'github-dark';
  });

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    window.localStorage.setItem('web-docs-theme', theme);
  }, [theme]);

  useEffect(() => {
    const controller = new AbortController();
    // Сначала определяем режим. Мировая документация никогда не должна попадать
    // в глобальный кэш одиночной галактики, в том числе после ответа в чате.
    setConnectionError(undefined);
    connectToRag(
      controller.signal,
      async (info, chatScope) => {
        setConnectionError(undefined);
        if (!info) void loadDocumentation();
        await connectChats(controller.signal, info, chatScope);
        if (!controller.signal.aborted) setWorld(info);
      },
      setConnectionError,
    );
    return () => controller.abort();
  }, [attempt]);

  if (world === undefined)
    return (
      <main className="content" role="status">
        {connectionError ? (
          <>
            <p>Нет связи с Cognidoc. Повторяю подключение автоматически.</p>
            <p>{connectionError}</p>
            <button type="button" onClick={() => setAttempt((value) => value + 1)}>
              Подключиться сейчас
            </button>
          </>
        ) : (
          'Подключаюсь к Cognidoc…'
        )}
      </main>
    );
  return (
    <div className={world ? 'layout layout-world' : 'layout'}>
      <header className="header">
        <strong className="header__title">
          {world?.universe ?? doc?.project ?? 'Спроси Вики'}
        </strong>
        <span className="header__count">
          {world
            ? 'Галактик · ' + world.galaxies.length
            : doc
              ? `${doc.summary.files} частей · ${doc.summary.groups} категорий`
              : 'Вопросы о галактике'}
        </span>
        <label className="header__theme">
          Тема
          <select
            className="header__theme-select"
            aria-label="Цветовая схема"
            value={theme}
            onChange={(event) => setTheme(event.target.value as Theme)}
          >
            {THEMES.map(({ value, label }) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <DisplaySettings />
      </header>
      <Sidebar world={world ?? undefined} />
      <main className="content">
        <WikiRoutes world={world ?? undefined} />
      </main>
    </div>
  );
}

export function App() {
  return (
    <BrowserRouter>
      <Layout />
    </BrowserRouter>
  );
}
