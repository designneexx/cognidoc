import { graphlib, layout as dagreLayout } from '@dagrejs/dagre';
import {
  Background,
  Controls,
  Handle,
  Position,
  ReactFlow,
  type Edge,
  type Node,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import type { CallFlowEdge, CallFlowNode } from '../ask/chat';
import type { AnswerCallFlow } from '../ask/turn';
import { routeOf } from '../docs/doc';

/**
 * Дерево вызовов в ответе.
 *
 * Отвечает не «из чего состоит система», а «что выполняется и в каком
 * порядке»: от обработчика кнопки через HTTP до этапов сервиса. Поэтому
 * раскладка сверху вниз, как у трассы, а не снизу вверх, как у фундамента.
 *
 * Рёбра различаются по виду: переход через HTTP — пунктиром и цветом,
 * подписка на событие — тоже отдельно. Смешать их с обычным вызовом значило
 * бы показать связи, которых в исполнении нет.
 */

const NODE_WIDTH = 200;
const NODE_HEIGHT = 60;

/** Как ребро выглядит: HTTP видно сразу, вызов — сплошной. */
const EDGE_STYLE: Record<CallFlowEdge['kind'], { className: string; dashed: boolean; label: string }> = {
  calls: { className: 'trace__edge', dashed: false, label: '' },
  'method-call': { className: 'trace__edge trace__edge--method', dashed: true, label: 'метод' },
  'event-handler': { className: 'trace__edge trace__edge--event', dashed: true, label: 'событие' },
  'http-request': { className: 'trace__edge trace__edge--http', dashed: false, label: 'HTTP' },
  'http-route': { className: 'trace__edge trace__edge--http', dashed: false, label: 'маршрут' },
};

function layout(nodes: CallFlowNode[], edges: CallFlowEdge[]): { nodes: Node[]; edges: Edge[] } {
  const g = new graphlib.Graph({ multigraph: true });
  g.setGraph({ rankdir: 'TB', nodesep: 24, ranksep: 64, marginx: 16, marginy: 16 });
  g.setDefaultEdgeLabel(() => ({}));

  for (const node of nodes) g.setNode(node.id, { width: NODE_WIDTH, height: NODE_HEIGHT });
  for (const edge of edges) g.setEdge(edge.source, edge.target, {}, edge.id);
  dagreLayout(g);

  const known = new Set(nodes.map((node) => node.id));
  const pointOf = (id: string): { x: number; y: number } => {
    const point = g.node(id) as { x?: number; y?: number } | undefined;

    return { x: point?.x ?? 0, y: point?.y ?? 0 };
  };

  return {
    nodes: nodes.map((node) => {
      const point = pointOf(node.id);

      return {
        id: node.id,
        type: 'call',
        position: {
          x: (point.x ?? 0) - NODE_WIDTH / 2,
          y: (point.y ?? 0) - NODE_HEIGHT / 2,
        },
        data: node as unknown as Record<string, unknown>,
      };
    }),
    edges: edges
      // Ребро к узлу, который не влез в лимит, рисовать не к чему.
      .filter((edge) => known.has(edge.source) && known.has(edge.target))
      .map((edge) => {
        const style = EDGE_STYLE[edge.kind];

        return {
          id: edge.id,
          source: edge.source,
          target: edge.target,
          type: 'smoothstep',
          className: style.className,
          label: style.label || undefined,
          labelShowBg: false,
          animated: edge.kind === 'http-request' || edge.kind === 'http-route',
          markerEnd: { type: 'arrowclosed', width: 12, height: 12 },
        };
      }),
  };
}

function CallNodeView({ data }: { data: Record<string, unknown> }) {
  const node = data as unknown as CallFlowNode;
  const isHttp = node.kind === 'http';

  return (
    <div
      className={`flow__node trace__node${isHttp ? ' trace__node--http' : ''}`}
      title={`${node.relPath}:${node.fromLine}`}
    >
      <Handle type="target" position={Position.Top} />
      <span className="flow__node-label">{node.name}</span>
      <span className="flow__node-path">
        {node.relPath.split('/').slice(-2).join('/')}:{node.fromLine}
      </span>
      <Handle type="source" position={Position.Bottom} />
    </div>
  );
}

const NODE_TYPES = { call: CallNodeView };

function Legend({ flow }: { flow: AnswerCallFlow }) {
  if (flow.nodes.length === 0) return null;

  const unresolved =
    flow.unresolved > 0
      ? ` Не разрешено вызовов: ${flow.unresolved} — внешние функции и методы стандартной библиотеки.`
      : '';

  return (
    <p className="flow__hint">
      Сверху — точка входа, ниже — что она вызывает. Пунктир — вызов метода или подписка на
      событие, HTTP — переход между клиентом и сервисом. Шагов: {flow.nodes.length}.{unresolved}{' '}
      Щёлкните шаг, чтобы открыть файл.
    </p>
  );
}

export function CallTraceGraph({ flow }: { flow: AnswerCallFlow }) {
  const navigate = useNavigate();
  const laid = useMemo(() => layout(flow.nodes, flow.edges), [flow.nodes, flow.edges]);

  if (flow.nodes.length === 0) return null;

  /** Шаг — это место в коде: клик открывает страницу файла. */
  const open = (id: string): void => {
    const node = flow.nodes.find((item) => item.id === id);
    if (!node) return;

    navigate(`${routeOf(node.relPath)}#node-${encodeURIComponent(node.name)}`);
  };

  return (
    <div className="flow">
      <Legend flow={flow} />
      <div className="flow__canvas">
        <ReactFlow
          nodes={laid.nodes}
          edges={laid.edges}
          nodeTypes={NODE_TYPES}
          onNodeClick={(_event, node) => open(node.id)}
          fitView
          fitViewOptions={{ padding: 0.12 }}
          proOptions={{ hideAttribution: true }}
          nodesDraggable
          nodesConnectable={false}
          elementsSelectable
        >
          <Background gap={16} size={1} />
          <Controls showInteractive={false} />
        </ReactFlow>
      </div>
    </div>
  );
}
