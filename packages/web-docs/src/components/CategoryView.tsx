import { graphlib, layout as dagreLayout } from '@dagrejs/dagre';
import {
  Background,
  Controls,
  Handle,
  Position,
  ReactFlow,
  type Edge,
  type Node,
  type NodeProps,
} from '@xyflow/react';
import { useMemo, useState } from 'react';
import '@xyflow/react/dist/style.css';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { buildCategoryGraph, type CategoryGraph, type GraphNode } from '../docs/categoryGraph';
import { categoryRoute, DOC, findCategory, nodeAnchor, routeOf } from '../docs/doc';

/**
 * Страница возможности: описание, граф и сущности.
 *
 * Граф показывает сразу все сущности категории — в этом его смысл: связи
 * внутри категории видно целиком, а не по одной части за клик. Наружу
 * сущность ведёт не к чужой сущности, а к чужой возможности: иначе категория
 * на 72 сущности утаскивала бы за собой весь проект.
 *
 * Справа — карточка выбранного узла. Это замена прежним раскрывающимся
 * спискам в боковой панели: подробности по требованию, а не всегда.
 */

const NODE_WIDTH = 168;
const NODE_HEIGHT = 54;

/**
 * Класс ребра. Три вида — три разных смысла:
 * `outer` — опираемся на чужую возможность, `incoming` — она опирается на нас.
 * Без разделения читатель видит связь, но не видит, в какую сторону.
 */
function edgeClass(kind: CategoryGraph['edges'][number]['kind']): string {
  return kind === 'inner' ? 'graph__edge' : `graph__edge graph__edge--${kind}`;
}

/** Раскладка слоями: слева то, что ни на кого не опирается, справа — зависимое. */
function layout(graph: CategoryGraph): { nodes: Node[]; edges: Edge[] } {
  const g = new graphlib.Graph({ multigraph: true });
  g.setGraph({ rankdir: 'LR', nodesep: 26, ranksep: 96, marginx: 20, marginy: 20 });
  g.setDefaultEdgeLabel(() => ({}));

  for (const node of graph.nodes) {
    g.setNode(node.id, {
      width: NODE_WIDTH,
      height: node.kind === 'entity' ? NODE_HEIGHT : NODE_HEIGHT - 8,
    });
  }

  for (const edge of graph.edges) g.setEdge(edge.source, edge.target, {}, edge.id);

  dagreLayout(g);

  const positionOf = (id: string): { x: number; y: number } => {
    const point = g.node(id) as { x?: number; y?: number } | undefined;

    return { x: (point?.x ?? 0) - NODE_WIDTH / 2, y: (point?.y ?? 0) - NODE_HEIGHT / 2 };
  };

  const nodes: Node[] = graph.nodes.map((node) => ({
    id: node.id,
    type: 'unit',
    position: positionOf(node.id),
    data: node as unknown as Record<string, unknown>,
  }));

  const edges: Edge[] = graph.edges.map((edge) => ({
    id: edge.id,
    source: edge.source,
    target: edge.target,
    type: 'smoothstep',
    className: edgeClass(edge.kind),
    // Стрелка нужна: без неё направление зависимости угадывается по цвету.
    markerEnd: { type: 'arrowclosed', width: 12, height: 12 },
  }));

  return { nodes, edges };
}

function UnitNode({ data, selected }: NodeProps) {
  const node = data as unknown as GraphNode;

  return (
    <div
      className={[
        'graph__node',
        node.kind === 'category' ? 'graph__node--category' : '',
        node.kind === 'category' && node.role ? `graph__node--${node.role}` : '',
        selected ? 'graph__node--selected' : '',
      ]
        .filter(Boolean)
        .join(' ')}
    >
      <Handle type="target" position={Position.Left} className="graph__handle" />
      <span className="graph__node-label">{node.label}</span>
      <span className="graph__node-sub">{node.sublabel}</span>
      <Handle type="source" position={Position.Right} className="graph__handle" />
    </div>
  );
}

const NODE_TYPES = { unit: UnitNode };

/**
 * Легенда: без неё три цвета связей ничего не значат.
 *
 * Цвета не выдуманы заново — они те же классы, что и на канвасе, поэтому
 * легенда не разойдётся с графом при правке стилей.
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

function Detail({ node }: { node: GraphNode | undefined }) {
  // Узел категории сюда не попадает: клик по нему уводит на её страницу.
  if (!node || node.kind === 'category') {
    return (
      <aside className="cat__detail cat__detail--empty">
        <p>Выберите сущность на графе, чтобы увидеть подробности.</p>
        <p>Пунктирный узел — другая возможность: клик откроет её страницу.</p>
      </aside>
    );
  }

  return (
    <aside className="cat__detail">
      <p className="cat__detail-kind">{node.sublabel}</p>
      <h3>{node.label}</h3>
      {node.description ? <p className="cat__detail-text">{node.description}</p> : null}
      {node.relPath ? (
        <p className="cat__detail-meta">
          <Link to={`${routeOf(node.relPath)}#${nodeAnchor(node.name ?? '')}`}>
            {node.relPath}:{node.line}
          </Link>
        </p>
      ) : null}
    </aside>
  );
}

function Graph({ graph }: { graph: CategoryGraph }) {
  const navigate = useNavigate();
  const [selected, setSelected] = useState<string | null>(null);
  const laid = useMemo(() => layout(graph), [graph]);
  const current = graph.nodes.find((node) => node.id === selected);

  if (graph.nodes.length === 0) {
    return <p className="cat__hint">У этой возможности нет описанных сущностей.</p>;
  }

  /**
   * Клик по сущности — подробности справа, по чужой категории — переход.
   * Карточка для категории была бы лишним шагом: всё, что о ней можно
   * сказать, сказано на её собственной странице.
   */
  const onNodeClick = (id: string): void => {
    const node = graph.nodes.find((item) => item.id === id);

    if (node?.kind === 'category' && node.category) {
      navigate(categoryRoute(node.category));
      return;
    }

    setSelected(id);
  };

  return (
    <div className="cat__graph">
      <div className="cat__canvas">
        <ReactFlow
          nodes={laid.nodes}
          edges={laid.edges}
          nodeTypes={NODE_TYPES}
          onNodeClick={(_event, node) => onNodeClick(node.id)}
          fitView
          fitViewOptions={{ padding: 0.15 }}
          proOptions={{ hideAttribution: true }}
          nodesDraggable
          nodesConnectable={false}
          elementsSelectable
        >
          <Background gap={18} size={1} />
          <Controls showInteractive={false} />
        </ReactFlow>
      </div>
      <Detail node={current} />
    </div>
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
              {nodes.map((node) => (
                <li key={node.id}>
                  <Link to={`${routeOf(node.relPath ?? '')}#${nodeAnchor(node.name ?? '')}`}>
                    {node.label}
                  </Link>
                  <span className="links__why"> — {node.description}</span>
                </li>
              ))}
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
        <h2>Как связано</h2>{' '}
        <p className="cat__hint">
          Слева — то, на что опираются сущности, справа — то, что опирается на них. Связь с другой
          возможностью свёрнута до её названия: открыть её можно в один клик. Три вида связи
          различаются цветом и линией.
        </p>
        <Legend />
        <Graph key={category.name} graph={graph} />
      </section>

      <Entities graph={graph} />
      <Sources parts={category.parts} />
    </article>
  );
}
