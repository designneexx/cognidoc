import { useEffect, useState } from 'react';
import { BrowserRouter, Route, Routes } from 'react-router-dom';
import { AskWiki } from './components/AskWiki';
import { CategoryView } from './components/CategoryView';
import { DisplaySettings } from './components/DisplaySettings';
import { Overview } from './components/Overview';
import { PageView } from './components/PageView';
import { Sidebar } from './components/Sidebar';
import { DOC } from './docs/doc';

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

function Layout() {
  const [theme, setTheme] = useState<Theme>(() => {
    if (typeof window === 'undefined') return 'github-dark';
    const saved = window.localStorage.getItem('web-docs-theme');
    return THEMES.some(({ value }) => value === saved) ? (saved as Theme) : 'github-dark';
  });

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    window.localStorage.setItem('web-docs-theme', theme);
  }, [theme]);

  return (
    <div className="layout">
      <header className="header">
        <strong className="header__title">{DOC?.project ?? 'Документация проекта'}</strong>
        <span className="header__count">
          {DOC ? `${DOC.summary.files} частей · ${DOC.summary.groups} категорий` : 'не создана'}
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
        <Routes>
          <Route path="/" element={<Overview />} />
          <Route path="/ask" element={<AskWiki />} />
          <Route path="/category/:name" element={<CategoryView />} />
          <Route path="/page/:relPath" element={<PageView />} />
          <Route path="*" element={<Overview />} />
        </Routes>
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
