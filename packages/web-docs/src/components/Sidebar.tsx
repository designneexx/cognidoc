import { useMemo, useState } from 'react';
import { NavLink } from 'react-router-dom';
import { categoryRoute, childrenOf, DOC, type DocCategory } from '../docs/doc';

/**
 * Навигация: ровно по одной странице на категорию.
 *
 * Прежде здесь было дерево: категория раскрывалась в список своих сущностей
 * и частей системы. Дерева в данных не существует — все категории плоские,
 * `parent` и `children` пусты, — а список узлов в раскрытом виде доходил до
 * семидесяти строк и вытеснял из навигации соседние категории. Сущности
 * никуда не делись: они на странице категории, вместе с графом связей,
 * и это их единственное место.
 *
 * Технические категории вынесены вниз отдельным блоком. Они описывают
 * обслуживание разработки, а не работу продукта, и в общем списке занимали
 * место наравне с настоящими возможностями.
 */

/** Категории, которые описывают обслуживание, а не продукт. */
const TECHNICAL = new Set(['Тесты', 'Конфигурация и сборка']);

function matchesCategory(category: DocCategory, query: string): boolean {
  const needle = query.toLowerCase();

  return (
    category.name.toLowerCase().includes(needle) ||
    category.rationale.toLowerCase().includes(needle) ||
    category.summary.toLowerCase().includes(needle) ||
    (category.nodes ?? []).some(
      (node) =>
        node.name.toLowerCase().includes(needle) ||
        (node.owner ?? '').toLowerCase().includes(needle) ||
        (node.label ?? '').toLowerCase().includes(needle) ||
        node.description.toLowerCase().includes(needle),
    )
  );
}

function CategoryEntry({ category }: { category: DocCategory }) {
  const count = (category.nodes ?? []).length;

  return (
    <li>
      <NavLink
        to={categoryRoute(category.name)}
        className="sidebar__category"
        title={category.rationale || category.summary}
      >
        <span className="sidebar__category-name">{category.name}</span>
        <span className="sidebar__category-count">{count}</span>
      </NavLink>
    </li>
  );
}

function Section({ title, items }: { title: string; items: DocCategory[] }) {
  if (items.length === 0) return null;

  return (
    <div className="sidebar__section">
      {title ? <p className="sidebar__heading">{title}</p> : null}
      <ul className="sidebar__categories">
        {items.map((category) => (
          <CategoryEntry key={category.name} category={category} />
        ))}
      </ul>
    </div>
  );
}

export function Sidebar() {
  const [query, setQuery] = useState('');
  const roots = useMemo(() => childrenOf(undefined), []);
  const needle = query.trim();

  const found = useMemo(
    () => (needle ? roots.filter((category) => matchesCategory(category, needle)) : roots),
    [needle, roots],
  );

  const product = found.filter((category) => !TECHNICAL.has(category.name));
  const technical = found.filter((category) => TECHNICAL.has(category.name));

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
        placeholder="Поиск по возможностям"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
      />

      {found.length === 0 ? (
        <p className="sidebar__empty">Ничего не найдено. Всего возможностей: {roots.length}.</p>
      ) : (
        <>
          <Section title="" items={product} />
          <Section title="Обслуживание" items={technical} />
        </>
      )}

      {DOC ? (
        <p className="sidebar__total">
          {DOC.summary.groups} возможностей · {DOC.summary.files} частей
        </p>
      ) : null}
    </nav>
  );
}
