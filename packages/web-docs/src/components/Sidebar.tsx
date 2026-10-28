import { useMemo, useState } from 'react';
import { NavLink } from 'react-router-dom';
import { routeOf } from '../docs/links';
import { detailPages, INDEX_PAGE, MAIN_PAGE, PAGES } from '../docs/source';
import { buildTree } from '../docs/tree';
import type { DocPage } from '../docs/types';
import { TreeView } from './TreeView';

const ENTRY_POINTS = [
  { page: MAIN_PAGE, label: 'Порядок изучения' },
  { page: INDEX_PAGE, label: 'Справочник по файлам' },
];

function matches(page: DocPage, query: string): boolean {
  const needle = query.toLowerCase();

  return page.path.toLowerCase().includes(needle) || page.title.toLowerCase().includes(needle);
}

function SearchResults({ query }: { query: string }) {
  const found = detailPages().filter((page) => matches(page, query));

  if (found.length === 0) return <p className="sidebar__empty">Ничего не найдено</p>;

  return (
    <ul className="tree tree--flat">
      {found.slice(0, 50).map((page) => (
        <li key={page.path} className="tree__item">
          <NavLink to={routeOf(page.path)} className="tree__label">
            {page.path.slice('details/'.length, -'.md'.length)}
          </NavLink>
        </li>
      ))}
    </ul>
  );
}

export function Sidebar() {
  const [query, setQuery] = useState('');
  const tree = useMemo(buildTree, []);
  const available = ENTRY_POINTS.filter((entry) => PAGES.has(entry.page));

  return (
    <nav className="sidebar">
      <ul className="sidebar__entries">
        <li>
          <NavLink to="/ask" className="sidebar__entry sidebar__entry--ask" end>
            ✦ Спроси Вики
          </NavLink>
        </li>
        {available.map((entry) => (
          <li key={entry.page}>
            <NavLink to={routeOf(entry.page)} className="sidebar__entry" end>
              {entry.label}
            </NavLink>
          </li>
        ))}
      </ul>

      <input
        className="sidebar__search"
        type="search"
        placeholder="Поиск по файлам"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
      />

      {query ? <SearchResults query={query} /> : <TreeView nodes={tree} />}
    </nav>
  );
}
