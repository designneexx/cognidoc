import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import { AskWiki } from './components/AskWiki';
import { PageView } from './components/PageView';
import { Sidebar } from './components/Sidebar';
import { MAIN_PAGE, PAGES } from './docs/source';
import { routeOf } from './docs/links';

function Layout() {
  return (
    <div className="layout">
      <header className="header">
        <strong>Представление проекта</strong>
        <span className="header__count">{PAGES.size} страниц</span>
      </header>
      <Sidebar />
      <main className="content">
        <Routes>
          <Route path="/" element={<Navigate to={routeOf(MAIN_PAGE)} replace />} />
          <Route path="/ask" element={<AskWiki />} />
          <Route path="*" element={<PageView />} />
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
