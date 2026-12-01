import { BrowserRouter, Route, Routes } from 'react-router-dom';
import { AskWiki } from './components/AskWiki';
import { CategoryView } from './components/CategoryView';
import { Overview } from './components/Overview';
import { PageView } from './components/PageView';
import { Sidebar } from './components/Sidebar';
import { DOC } from './docs/doc';

function Layout() {
  return (
    <div className="layout">
      <header
        className="header"
        style={{ background: 'linear-gradient(110deg, #101522, #17172b, #101522)' }}
      >
        <strong className="header__title">{DOC?.project ?? 'Документация проекта'}</strong>
        <span className="header__count">
          {DOC ? `${DOC.summary.files} частей · ${DOC.summary.groups} категорий` : 'не создана'}
        </span>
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
