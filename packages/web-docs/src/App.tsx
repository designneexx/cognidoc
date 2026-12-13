import { useEffect, useState } from 'react';
import { BrowserRouter, Route, Routes } from 'react-router-dom';
import { AskWiki } from './components/AskWiki';
import { DisplaySettings } from './components/DisplaySettings';
import { Sidebar } from './components/Sidebar';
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
  // Старые закладки тоже открывают единственную страницу приложения.
  return (
    <Routes>
      <Route path="*" element={<AskWiki />} />
    </Routes>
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
