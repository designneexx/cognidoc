import { useEffect, useState } from 'react';
import { BrowserRouter, useLocation, useNavigate } from 'react-router-dom';
import { chatActions, useChats } from './ask/sessions';
import { AskWiki } from './components/AskWiki';
import { DisplaySettings } from './components/DisplaySettings';
import { Sidebar } from './components/Sidebar';
import { Visualization } from './components/Visualization';
import { loadDocumentation, useDocumentation } from './docs/doc';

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

export function WikiRoutes() {
  const { chats, activeId } = useChats();
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const visualize = pathname === '/visualization';
  const requested = pathname.startsWith('/ask/') ? pathname.slice('/ask/'.length) : undefined;
  const selected = chats.find((chat) => chat.id === requested)?.id ?? activeId;
  useEffect(() => {
    if (visualize) return;
    chatActions.select(selected);
    if (pathname !== `/ask/${selected}`) navigate(`/ask/${selected}`, { replace: true });
  }, [selected, pathname, navigate, visualize]);
  // Контроллер потока остаётся смонтированным при переключении разговора.
  // Только активный чат рисует интерфейс и граф; удаление размонтирует его.
  return (
    <>
      {chats.map((chat) => (
        <AskWiki key={chat.id} chat={chat} active={!visualize && chat.id === selected} />
      ))}
      {visualize && <Visualization />}
    </>
  );
}

function Layout() {
  const doc = useDocumentation();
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
    void loadDocumentation();
  }, []);

  return (
    <div className="layout">
      <header className="header">
        <strong className="header__title">{doc?.project ?? 'Спроси Вики'}</strong>
        <span className="header__count">
          {doc
            ? `${doc.summary.files} частей · ${doc.summary.groups} категорий`
            : 'Вопросы о проекте'}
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
      <Sidebar />
      <main className="content">
        <WikiRoutes />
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
