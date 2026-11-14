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

const NODE_WIDTH = 210;
const NODE_HEIGHT = 64;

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
      .map((edge) => ({
        id: edge.id,
        source: edge.source,
        target: edge.target,
        type: 'smoothstep',
        /**
         * Переход через границу рисуется отдельно: клиент не вызывает серверную
         * функцию, он шлёт запрос по адресу. Сплошная линия выдала бы его
         * за вызов, которого в исполнении нет.
         */
        className:
          edge.kind === 'boundary'
            ? `trace__edge trace__edge--boundary trace__edge--${edge.boundary?.status ?? 'unverified'}`
            : 'trace__edge',
        label: edge.kind === 'boundary' ? edge.boundary?.detail : undefined,
        labelStyle: { fontSize: 10 },
        labelBgStyle: { fillOpacity: 0.85 },
        markerEnd: { type: 'arrowclosed', width: 12, height: 12 },
      })),
  };
}

/**
 * Карточка шага.
 *
 * Подпись из документации идёт первой и крупно: «отправляет вопрос и передаёт
 * события» читается, а `runChat` — нет. Имя в коде остаётся ниже мелким:
 * по нему шаг находят в файле. Вид сущности различим цветом полосы — функции,
 * типы и константы на трассе ведут себя по-разному.
 */
function CallNodeView({ data }: { data: Record<string, unknown> }) {
  const node = data as unknown as CallFlowNode;

  return (
    <div
      className={`flow__node trace__node trace__node--${node.kind}${node.root ? ' trace__node--root' : ''}`}
      title={node.declaration ?? `${node.relPath}:${node.fromLine}`}
    >
      <Handle type="target" position={Position.Top} />
      <span className="flow__node-label">{node.label ?? node.name}</span>
      <span className="flow__node-path">
        {node.name} · {node.relPath.split('/').slice(-2).join('/')}:{node.fromLine}
      </span>
      <Handle type="source" position={Position.Bottom} />
    </div>
  );
}

const NODE_TYPES = { call: CallNodeView };

function Legend({ flow }: { flow: AnswerCallFlow }) {
  if (flow.nodes.length === 0) return null;

  const truncated =
    flow.truncated > 0
      ? ` Не показано связей: ${flow.truncated} — за пределом обхода или без описания в документации.`
      : '';

  return (
    <p className="flow__hint">
      Сверху — точка входа, ниже — на что она опирается. Подпись берётся из документации, поэтому у
      шага видно смысл, а не только имя. Шагов: {flow.nodes.length}.{truncated} Щёлкните шаг, чтобы
      открыть файл.
    </p>
  );
}

export function CallTraceGraph({ flow }: { flow: AnswerCallFlow }) {
  const navigate = useNavigate();
  const functionNodes = useMemo(() => flow.nodes.filter((node) => node.kind === 'function'), [flow.nodes]);
  const functionIds = useMemo(() => new Set(functionNodes.map((node) => node.id)), [functionNodes]);
  const functionEdges = useMemo(
    () => flow.edges.filter((edge) => functionIds.has(edge.source) && functionIds.has(edge.target)),
    [flow.edges, functionIds],
  );
  const functionFlow = useMemo(
    () => ({ ...flow, nodes: functionNodes, edges: functionEdges }),
    [flow, functionNodes, functionEdges],
  );
  const laid = useMemo(() => layout(functionFlow.nodes, functionFlow.edges), [functionFlow.nodes, functionFlow.edges]);
  if (flow.nodes.length === 0) return null;
  if (functionNodes.length === 0) return null;

  /** Шаг — это место в коде: клик открывает страницу файла. */
  const open = (id: string): void => {
    const node = functionNodes.find((item) => item.id === id);
        if (!node) return;

    navigate(`${routeOf(node.relPath)}#node-${encodeURIComponent(node.name)}`);
  };

  return (
    <div className="flow">
      <Legend flow={functionFlow} />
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
