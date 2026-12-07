import { Link } from 'react-router-dom';
import { categoryRoute, childrenOf, DOC } from '../docs/doc';
import { MarkdownView } from './MarkdownView';
import { ProjectGraph3D } from './ProjectGraph3D';

/**
 * Обзор проекта: единственная страница, целиком написанная моделью.
 * Остальные собираются из данных, поэтому markdown нужен только здесь.
 */
export function Overview() {
  if (!DOC) {
    return (
      <article className="page">
        <h1>Документации пока нет</h1>
        <p>
          Сервис не вернул документацию из базы. Запустите <code>npm run generate:jsdoc</code> — он
          разберёт проект и опубликует документацию в PostgreSQL. Если генерация уже была,
          опубликуйте готовый результат командой <code>npm run docs:index</code>.
        </p>
      </article>
    );
  }

  return (
    <article className="page">
      <h1>{DOC.project}</h1>
      <p className="page__purpose">{DOC.purpose}</p>

      <p className="page__facts">
        <span>{DOC.summary.files} частей</span>
        <span>{DOC.summary.groups} категорий</span>
        <span>{DOC.summary.layers} слоёв</span>
        <span>{DOC.summary.verifiedClaims} проверенных утверждений</span>
      </p>

      <ProjectGraph3D />

      <section className="sec">
        <h2>Части системы</h2>
        <p className="cat__hint">Категории выведены из содержимого проекта, а не заданы заранее.</p>
        <ul className="links">
          {childrenOf(undefined).map((category) => (
            <li key={category.name}>
              <Link to={categoryRoute(category.name)}>{category.name}</Link>
              {category.rationale ? (
                <span className="links__why"> — {category.rationale}</span>
              ) : null}
              <span className="cat__size"> · частей: {category.coveredParts.length}</span>
            </li>
          ))}
        </ul>
      </section>

      <MarkdownView markdown={DOC.overview} />
    </article>
  );
}
