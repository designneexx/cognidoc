import { useMemo } from 'react';
import { Link, useParams } from 'react-router-dom';
import { buildCategoryGraph, type CategoryGraph, type GraphNode } from '../docs/categoryGraph';
import { DOC, findCategory, nodeAnchor, nodeTitle, routeOf } from '../docs/doc';
import { CategoryGraphView } from './CategoryGraphView';
import { CategoryGraph3D } from './CategoryGraph3D';
import { MarkdownView } from './MarkdownView';
import { RecentEntities } from './RecentEntities';

/**
 * Страница возможности: описание, граф и сущности.
 *
 * Граф показывает сразу все сущности категории — в этом его смысл: связи
 * внутри категории видно целиком, а не по одной части за клик. Наружу
 * сущность ведёт не к чужой сущности, а к чужой возможности: иначе категория
 * на 72 сущности утаскивала бы за собой весь проект.
 *
 * Сам граф живёт в отдельном модуле: там раскладка, порты и подсветка,
 * и им же проверяется, кто с кем связан. Здесь — только страница.
 */

/**
 * Легенда: без неё три вида связи ничего не значат.
 *
 * Классы те же, что на канвасе, поэтому легенда не разойдётся с графом
 * при правке стилей. Про цвета источников здесь не сказано намеренно:
 * они меняются от категории к категории и объяснены на самой полосе узла.
 */
function Legend() {
  return (
    <ul className="cat__legend">
      <li>
        <span className="cat__legend-line cat__legend-line--inner" />
        зависимость внутри возможности
      </li>
      <li>
        <span className="cat__legend-line cat__legend-line--outer" />
        опирается на другую возможность
      </li>
      <li>
        <span className="cat__legend-line cat__legend-line--incoming" />
        другая возможность опирается на эту
      </li>
      <li>
        <span className="cat__legend-box" />
        возможность, на которую смотрят
      </li>
    </ul>
  );
}

/** Что легло в основу категории: части системы, по которым она собрана. */
function Sources({ parts }: { parts: string[] }) {
  if (parts.length === 0) return null;

  return (
    <section className="sec">
      <h2>На основании чего составлена</h2>
      <p className="cat__hint">
        Описание выше выведено из этих частей системы — каждую можно открыть и проверить.
      </p>
      <ul className="links">
        {parts.map((relPath) => (
          <li key={relPath}>
            <Link to={routeOf(relPath)}>
              <code>{relPath}</code>
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}

function Entities({ graph }: { graph: CategoryGraph }) {
  const entities = graph.nodes.filter((node) => node.kind === 'entity');
  if (entities.length === 0) return null;

  const byFile = new Map<string, GraphNode[]>();
  for (const node of entities) {
    const key = node.relPath ?? '';
    byFile.set(key, [...(byFile.get(key) ?? []), node]);
  }

  return (
    <section className="sec">
      <h2>Сущности</h2>
      <p className="cat__hint">
        {entities.length} сущностей из {byFile.size} частей системы. Назначение сущности не
        совпадает с назначением файла, поэтому одна возможность собирается из разных файлов.
      </p>
      <div className="cat__entities">
        {[...byFile].map(([relPath, nodes]) => (
          <div className="cat__group" key={relPath}>
            <p className="cat__group-head">
              <code>{relPath}</code>
            </p>
            <ul className="links">
              {nodes.map((node) => {
                const pageNode = node.relPath
                  ? DOC?.pages[node.relPath]?.nodes.find(
                      (item) => item.name === node.name && item.owner === node.owner,
                    )
                  : undefined;

                return (
                  <li key={node.id}>
                    <div className="node">
                      <h3 className="node__name">
                        <Link to={`${routeOf(node.relPath ?? '')}#${nodeAnchor(node.name ?? '')}`}>
                          {node.name ? nodeTitle(node) : node.label}
                        </Link>
                        {pageNode ? <span className="node__kind">{pageNode.kind}</span> : null}
                        {pageNode ? (
                          <span className="node__lines">
                            {pageNode.relPath}:{pageNode.fromLine}–{pageNode.toLine}
                          </span>
                        ) : null}
                      </h3>
                      {pageNode?.tags.length ? (
                        <p className="node__tags">
                          {pageNode.tags.map((tag) => (
                            <span key={tag} className="node__tag">
                              {tag}
                            </span>
                          ))}
                        </p>
                      ) : null}
                      {node.label && node.label !== node.name ? (
                        <p className="cat__hint">Смысловое имя: {node.label}</p>
                      ) : null}
                      {pageNode?.detail ? <MarkdownView markdown={pageNode.detail} /> : null}
                    </div>
                  </li>
                );
              })}
            </ul>
          </div>
        ))}
      </div>
    </section>
  );
}

export function CategoryView() {
  const name = decodeURIComponent(useParams().name ?? '');
  const category = findCategory(name);
  const graph = useMemo(
    () => (category && DOC ? buildCategoryGraph(category, DOC.categories, DOC.pages) : undefined),
    [category],
  );

  if (!category || !graph) {
    return (
      <article className="page">
        <h1>Категории нет</h1>
        <p>В документации нет категории «{name}».</p>
      </article>
    );
  }

  return (
    <article className="page">
      <RecentEntities />
      <header className="page__head">
        <h1>{category.name}</h1>
        <p className="page__facts">
          <span>сущностей: {graph.stats.entities}</span>
          <span>связей внутри: {graph.stats.inner}</span>
          <span>выходов в другие возможности: {graph.stats.outer}</span>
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

      <section className="sec">
        <h2>Как связано</h2>
        <p className="cat__hint">
          Слева — то, на что опираются сущности, справа — то, что опирается на них. Цвет линии
          показывает, от какой сущности она идёт. Щёлкните узел, чтобы оставить только его связи.
        </p>
        <Legend />
        <CategoryGraphView key={category.name} graph={graph} />
      </section>

      <CategoryGraph3D graph={graph} />
      <Entities graph={graph} />
      <Sources parts={category.parts} />
    </article>
  );
}
