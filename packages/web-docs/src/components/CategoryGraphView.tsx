import { graphlib, layout as dagreLayout } from '@dagrejs/dagre';
import {
  Background,
  Controls,
  Handle,
  MiniMap,
  Position,
  ReactFlow,
  type Edge,
  type Node,
  type NodeProps,
  type ReactFlowInstance,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import type { CategoryGraph, GraphNode } from '../docs/categoryGraph';
import { categoryRoute, nodeAnchor, routeOf } from '../docs/doc';
import { paintSources } from '../docs/graphColors';
import { assignPorts, handleId, portOffset, portsOf } from '../docs/graphPorts';
import { MarkdownView } from './MarkdownView';

/**
 * Граф категории: узлы, разложенные слоями, и связи между ними.
 *
 * Три решения этого файла отвечают на один вопрос — «видно ли, кто с кем
 * связан». Цвет линии говорит, от кого она идёт. Свои точки подключения
 * у каждой линии не дают им слипнуться в одну. Выбор узла гасит всё лишнее,
 * оставляя только его связи.
 */

const NODE_WIDTH = 168;
const NODE_HEIGHT = 100;

/**
 * Класс ребра. Три вида — три разных смысла:
 * `outer` — опираемся на чужую возможность, `incoming` — она опирается на нас.
 * Без разделения читатель видит связь, но не видит, в какую сторону.
 */
function edgeClass(kind: CategoryGraph['edges'][number]['kind'], dimmed: boolean): string {
  const base = kind === 'inner' ? 'graph__edge' : `graph__edge graph__edge--${kind}`;

  return dimmed ? `${base} graph__edge--dim` : base;
}

/** Раскладка слоями: слева то, что ни на кого не опирается, справа — зависимое. */
function layout(graph: CategoryGraph, selected: string | null): { nodes: Node[]; edges: Edge[] } {
  const paint = paintSources(graph);
  const ports = assignPorts(graph);
  const layoutEdges = graph.edges.map((edge) => ({
    ...edge,
    source: edge.target,
    target: edge.source,
  }));

  const g = new graphlib.Graph({ multigraph: true });
  g.setGraph({ rankdir: 'BT', nodesep: 26, ranksep: 96, marginx: 20, marginy: 20 });
  g.setDefaultEdgeLabel(() => ({}));

  for (const node of graph.nodes) {
    g.setNode(node.id, {
      width: NODE_WIDTH,
      height: node.kind === 'entity' ? NODE_HEIGHT : NODE_HEIGHT - 8,
    });
  }

  for (const edge of layoutEdges) g.setEdge(edge.source, edge.target, {}, edge.id);

  dagreLayout(g);

  const positionOf = (id: string): { x: number; y: number } => {
    const point = g.node(id) as { x?: number; y?: number } | undefined;

    return { x: (point?.x ?? 0) - NODE_WIDTH / 2, y: (point?.y ?? 0) - NODE_HEIGHT / 2 };
  };

  const nodes: Node[] = graph.nodes.map((node) => ({
    id: node.id,
    type: 'unit',
    position: positionOf(node.id),
    data: {
      ...node,
      ...(paint.get(node.id) ? { tint: paint.get(node.id) } : {}),
      incomingPorts: portsOf(ports.incoming.get(node.id)),
      outgoingPorts: portsOf(ports.outgoing.get(node.id)),
      expanded: selected === node.id,
    } as unknown as Record<string, unknown>,
  }));

  /** Связи выбранного узла: всё прочее гасится, чтобы не читать через пёстрое. */
  const neighbours = new Set<string>();

  if (selected) {
    neighbours.add(selected);
    for (const edge of graph.edges) {
      if (edge.source === selected) neighbours.add(edge.target);
      if (edge.target === selected) neighbours.add(edge.source);
    }
  }

  const edges: Edge[] = graph.edges.map((edge) => {
    const dimmed = selected !== null && edge.source !== selected && edge.target !== selected;
    const color = edge.kind === 'inner' ? paint.get(edge.source) : undefined;
    const port = ports.edges.get(edge.id);

    return {
      id: edge.id,
      source: edge.source,
      target: edge.target,
      sourceHandle: port?.sourceHandle ?? handleId('out', 0),
      targetHandle: port?.targetHandle ?? handleId('in', 0),
      type: 'smoothstep',
      className: edgeClass(edge.kind, dimmed),
      /**
       * Цвет линии — цвет того, от кого она идёт. У связей с чужой
       * возможностью цвет не берётся: у них свой смысл в начертании,
       * и третий цветовой слой поверх него только запутал бы.
       */
      style: {
        ...(color ? { style: { stroke: color } } : {}),
        strokeWidth: 3,
      },
      // Стрелка нужна: без неё направление зависимости угадывается по цвету.
      markerEnd: {
        type: 'arrowclosed',
        width: 12,
        height: 12,
        ...(color ? { color } : {}),
      },
    };
  });

  return { nodes, edges };
}

/**
 * Узел с портами по числу связей.
 *
 * Порты невидимы, но именно они задают точки подключения: одна входная
 * точка на десять линий — та же ошибка, что одна полоса на все связи.
 */
function UnitNode({ data, selected }: NodeProps) {
  const node = data as unknown as GraphNode & {
    tint?: string;
    incomingPorts?: number;
    outgoingPorts?: number;
    expanded?: boolean;
  };

  const incoming = node.incomingPorts ?? 1;
  const outgoing = node.outgoingPorts ?? 1;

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
      /**
       * Полоса слева — того же цвета, что и линии от узла. Без неё читатель
       * видит цветную линию, но должен искать её начало глазами; с ней цвет
       * узла и цвет его связей опознаются как одно.
       */
      style={node.tint ? { borderLeftColor: node.tint } : undefined}
    >
      {Array.from({ length: incoming }, (_, index) => (
        <Handle
          key={handleId('in', index)}
          id={handleId('in', index)}
          type="target"
          position={Position.Left}
          className="graph__handle"
          style={{ top: portOffset(index, incoming) }}
        />
      ))}

      <span className="graph__node-label">{node.label}</span>
      <span className="graph__node-sub">{node.sublabel}</span>
      <span className="graph__node-sub">Внешних зависимостей: {incoming}</span>
      <span className="graph__node-sub">Внутренних зависимостей: {outgoing}</span>

      {node.expanded && node.kind === 'entity' && node.description ? (
        <div className="graph__node-detail" onClick={(event) => event.stopPropagation()}>
          <MarkdownView markdown={node.detail || node.description} />
        </div>
      ) : null}

      {Array.from({ length: outgoing }, (_, index) => (
        <Handle
          key={handleId('out', index)}
          id={handleId('out', index)}
          type="source"
          position={Position.Right}
          className="graph__handle"
          style={{ top: portOffset(index, outgoing) }}
        />
      ))}
    </div>
  );
}

const NODE_TYPES = { unit: UnitNode };

/** Боковая карточка выбранного узла. */
function GraphDetail({ graph, selected }: { graph: CategoryGraph; selected: string | null }) {
  const node = graph.nodes.find((item) => item.id === selected);
  const text = node?.detail ?? node?.description ?? '';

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
      {text ? <MarkdownView markdown={text} /> : null}
      {node.relPath ? (
        <p className="cat__detail-meta">
          <a href={detailHref(node)}>
            {node.relPath}:{node.line}
          </a>
        </p>
      ) : null}
    </aside>
  );
}

/** Ссылка на место в коде: читатель должен иметь возможность проверить. */
function detailHref(node: GraphNode): string {
  const path = node.relPath ?? '';
  const anchor = node.name ? `#${nodeAnchor(node.name)}` : '';

  return `${routeOf(path)}${anchor}`;
}

/**
 * Граф и карточка вместе: выбор узла живёт здесь, потому что подсвечивает
 * и связи на канвасе, и содержимое карточки. Разнести состояние по двум
 * компонентам значило бы поднимать его в страницу и мигать при перерисовке.
 */
export function CategoryGraphView({ graph }: { graph: CategoryGraph }) {
  const navigate = useNavigate();
  const [selected, setSelected] = useState<string | null>(null);
  const laid = useMemo(() => layout(graph, selected), [graph, selected]);
  const ref = useRef<HTMLDivElement>(null);
  const flowRef = useRef<ReactFlowInstance>(null);

  if (graph.nodes.length === 0) {
    return <p className="cat__hint">У этой возможности нет описанных сущностей.</p>;
  }

  /**
   * Клик по сущности — подсветка её связей, по чужой категории — переход.
   * Повторный клик по той же сущности снимает подсветку: иначе вернуть
   * граф к исходному виду можно только кликом по пустому месту.
   */
  const onNodeClick = (id: string): void => {
    const node = graph.nodes.find((item) => item.id === id);

    if (node?.kind === 'category' && node.category) {
      navigate(categoryRoute(node.category));
      return;
    }

    setSelected((current) => (current === id ? null : id));
  };

  const onEdgeClick = (_event: unknown, edge: Edge): void => {
    const target = laid.nodes.find((node) => node.id === edge.target);
    if (!target) return;

    const height = target.id.startsWith('category:') ? NODE_HEIGHT - 8 : NODE_HEIGHT;

    flowRef.current?.setCenter(target.position.x + NODE_WIDTH / 2, target.position.y + height / 2, {
      zoom: 1.5,
      duration: 500,
    });
  };

  return (
    <div className="cat__graph">
      <div className="cat__canvas" ref={ref}>
        <ReactFlow
          nodes={laid.nodes}
          edges={laid.edges}
          nodeTypes={NODE_TYPES}
          onNodeClick={(_event, node) => onNodeClick(node.id)}
          onPaneClick={() => setSelected(null)}
          onEdgeClick={onEdgeClick}
          fitView
          fitViewOptions={{ padding: 0.15 }}
          proOptions={{ hideAttribution: true }}
          nodesDraggable
          nodesConnectable={false}
          elementsSelectable
          onInit={(instance) => {
            flowRef.current = instance;
          }}
        >
          <Background gap={18} size={1} />
          <Controls showInteractive={false} />
          <MiniMap
            className="graph__minimap"
            nodeColor={(node) => {
              const data = node.data as { tint?: string; kind?: string };

              return data.tint ?? (data.kind === 'category' ? 'var(--muted)' : 'var(--accent)');
            }}
            maskColor="color-mix(in srgb, var(--bg) 68%, transparent)"
            pannable
            zoomable
          />
        </ReactFlow>
      </div>

      <GraphDetail graph={graph} selected={selected} />

      <button
        onClick={() => {
          ref.current?.requestFullscreen();
        }}
        type="submit"
      >
        На весь экран
      </button>
    </div>
  );
}
