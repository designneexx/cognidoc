import { Link, useParams } from 'react-router-dom';
import {
  categoryRoute,
  childrenOf,
  findCategory,
  findPage,
  routeOf,
  type DocCategory,
} from '../docs/doc';

/**
 * Страница категории.
 *
 * Категория здесь — предмет описания, а не заголовок над списком файлов.
 * Поэтому порядок такой: сначала что это и зачем, потом из чего состоит,
 * и только в конце — на основании каких именно частей системы это сказано.
 * Последнее обязательно: утверждение о категории проверяемо ровно настолько,
 * насколько видно, что в неё вошло.
 */

function Subcategories({ children }: { children: DocCategory[] }) {
  if (children.length === 0) return null;

  return (
    <section className="sec">
      <h2>Из чего состоит</h2>
      <ul className="links">
        {children.map((child) => (
          <li key={child.name}>
            <Link to={categoryRoute(child.name)}>{child.name}</Link>
            {child.rationale ? <span className="links__why"> — {child.rationale}</span> : null}
            <span className="cat__size"> · частей: {child.coveredParts.length}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** Что легло в основу категории: именно эти части системы, с их назначением. */
function Sources({ parts }: { parts: string[] }) {
  if (parts.length === 0) return null;

  return (
    <section className="sec">
      <h2>На основании чего составлена</h2>
      <p className="cat__hint">
        Описание выше выведено из этих частей системы — каждую можно открыть и проверить.
      </p>
      <ul className="links">
        {parts.map((relPath) => {
          const page = findPage(relPath);

          return (
            <li key={relPath}>
              <Link to={routeOf(relPath)}>{page?.title ?? relPath}</Link>
              {page?.purpose ? <span className="links__why"> — {page.purpose}</span> : null}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

export function CategoryView() {
  const name = decodeURIComponent(useParams().name ?? '');
  const category = findCategory(name);

  if (!category) {
    return (
      <article className="page">
        <h1>Категории нет</h1>
        <p>В документации нет категории «{name}».</p>
      </article>
    );
  }

  const children = childrenOf(category.name);

  return (
    <article className="page">
      <header className="page__head">
        {category.parent ? (
          <p className="cat__parent">
            <Link to={categoryRoute(category.parent)}>{category.parent}</Link>
          </p>
        ) : null}
        <h1>{category.name}</h1>
        <p className="page__facts">
          <span>частей: {category.coveredParts.length}</span>
          {children.length > 0 ? <span>подкатегорий: {children.length}</span> : null}
        </p>
        {category.rationale ? <p className="page__purpose">{category.rationale}</p> : null}
      </header>

      {category.summary ? (
        <section className="sec">
          <h2>О чём это</h2>
          <p>{category.summary}</p>
        </section>
      ) : null}

      {category.keyPoints.length > 0 ? (
        <section className="sec">
          <h2>Правила и решения</h2>
          <ul>
            {category.keyPoints.map((point) => (
              <li key={point}>{point}</li>
            ))}
          </ul>
        </section>
      ) : null}

      {category.constraints.length > 0 ? (
        <section className="sec">
          <h2>Ограничения и риски</h2>
          <ul>
            {category.constraints.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        </section>
      ) : null}

      <Subcategories children={children} />
      <Sources parts={category.parts} />
    </article>
  );
}
