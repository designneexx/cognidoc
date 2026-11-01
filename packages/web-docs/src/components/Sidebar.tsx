import { useMemo, useState } from 'react';
import { Link, NavLink } from 'react-router-dom';
import {
  allPages,
  categoryRoute,
  nodeAnchor,
  childrenOf,
  DOC,
  routeOf,
  type DocCategory,
  type DocPage,
} from '../docs/doc';

/**
 * Навигация по частям системы.
 *
 * Дерево строится по вложенности категорий, а файлы в нём — листья последнего
 * уровня, а не его основа. Ни одного названия раздела здесь не зашито:
 * и состав, и вложенность приходят от Классификатора, то есть выводятся из
 * содержимого проекта.
 */

const MAX_DEPTH = 6;

function matches(page: DocPage, query: string): boolean {
  const needle = query.toLowerCase();
  const relPathParts = page.relPath.toLowerCase().split('/');

  return (
    page.title.toLowerCase().includes(needle) ||
    page.relPath.toLowerCase().includes(needle) ||
    page.purpose.toLowerCase().includes(needle) || 
    page.name.toLowerCase().includes(needle) || 
    relPathParts.includes(needle) || 
    page.nodes.some((node) => node.name.toLowerCase().includes(needle))
  );
}

/**
 * Файл в навигации. Его сущности — вложенный уровень: файл это ящик,
 * а пользуются содержимым, поэтому до содержимого должен быть один клик.
 */
function PageLink({ page }: { page: DocPage }) {
  const link = (
    <NavLink to={routeOf(page.relPath)} className="group__page" title={page.purpose} end>
      {page.title}
      <span className="group__path">{page.relPath}</span>
    </NavLink>
  );

  if (page.nodes.length === 0) return <li>{link}</li>;

  return (
    <li>
      <details className="nodes">
        <summary>{link}</summary>
        <ul className="nodes__list">
          {page.nodes.map((node) => (
            <li key={node.name}>
              <Link
                to={`${routeOf(page.relPath)}#${nodeAnchor(node.name)}`}
                className="nodes__item"
                title={node.description}
              >
                {node.name}
                <span className="nodes__kind">{node.kind}</span>
              </Link>
            </li>
          ))}
        </ul>
      </details>
    </li>
  );
}

/**
 * Узел дерева. Глубина ограничена: ссылки на родителя приходят от модели,
 * и защита от зацикливания здесь дешевле доверия.
 */
function CategoryNode({ category, depth }: { category: DocCategory; depth: number }) {
  const children = depth < MAX_DEPTH ? childrenOf(category.name) : [];
  const pages = category.parts
    .map((relPath) => DOC?.pages[relPath])
    .filter((page): page is DocPage => page !== undefined);

  return (
    <details className="group" open={depth === 0}>
      <summary className="group__name">
        <NavLink to={categoryRoute(category.name)} className="group__link">
          {category.name}
        </NavLink>
        <span className="group__count">{category.coveredParts.length}</span>
      </summary>

      <div className="group__body">
        {children.map((child) => (
          <CategoryNode key={child.name} category={child} depth={depth + 1} />
        ))}

        {pages.length > 0 ? (
          <ul className="group__pages">
            {pages.map((page) => (
              <PageLink key={page.relPath} page={page} />
            ))}
          </ul>
        ) : null}
      </div>
    </details>
  );
}

export function Sidebar() {
  const [query, setQuery] = useState('');
  const pages = useMemo(allPages, []);
  const roots = useMemo(() => childrenOf(undefined), []);
  const found = query ? pages.filter((page) => matches(page, query)) : [];

  return (
    <nav className="sidebar">
      <ul className="sidebar__entries">
        <li>
          <NavLink to="/ask" className="sidebar__entry sidebar__entry--ask" end>
            ✦ Спроси Вики
          </NavLink>
        </li>
        <li>
          <NavLink to="/" className="sidebar__entry" end>
            Обзор проекта
          </NavLink>
        </li>
      </ul>

      <input
        className="sidebar__search"
        type="search"
        placeholder="Поиск по частям"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
      />

      {query ? (
        <ul className="group__pages">
          {found.slice(0, 60).map((page) => (
            <PageLink key={page.relPath} page={page} />
          ))}
        </ul>
      ) : (
        roots.map((category) => <CategoryNode key={category.name} category={category} depth={0} />)
      )}
    </nav>
  );
}
