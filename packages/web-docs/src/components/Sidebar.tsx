import { NavLink } from 'react-router-dom';

/** Единственная страница; данные категорий остаются доступны сервису ответов. */
export function Sidebar() {
  return (
    <nav className="sidebar" aria-label="Навигация">
      <ul className="sidebar__entries">
        <li>
          <NavLink to="/ask" className="sidebar__entry sidebar__entry--ask" end>
            ✦ Спроси Вики
          </NavLink>
        </li>
      </ul>
    </nav>
  );
}
