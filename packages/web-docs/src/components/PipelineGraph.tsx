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
import type { PipelineEdge, PipelineNode } from '../ask/chat';
import { nodeAnchor, routeOf } from '../docs/doc';

/**
 * Граф пайплайна в ответе: части системы в порядке работы.
 *
 * Вопрос «что происходит, когда я нажимаю кнопку» — про порядок, и текстом
 * его приходится держать в голове. Граф показывает последовательность сразу:
 * внизу то, что ни от чего не зависит, выше — то, что на него опирается,
 * сверху — то, с чего всё начинается.
 *
 * Направление снизу вверх задано раскладкой: рёбра разворачиваются, а
 * `rankdir: 'BT'` кладёт зависимое выше. Так читается как фундамент и этажи,
 * а не как список вызовов слева направо.
 */

const NODE_WIDTH = 190;
const NODE_HEIGHT = 56;

function layout(nodes: PipelineNode[], edges: PipelineEdge[]): { nodes: Node[]; edges: Edge[] } {
  const g = new graphlib.Graph({ multigraph: true });
  g.setGraph({ rankdir: 'BT', nodesep: 28, ranksep: 74, marginx: 16, marginy: 16 });
  g.setDefaultEdgeLabel(() => ({}));

  for (const node of nodes) {
    g.setNode(node.id, { width: NODE_WIDTH, height: NODE_HEIGHT });
  }

  /**
   * Ребро разворачивается: `source` зависит от `target`, а на экране
   * зависимость должна лежать НИЖЕ. Без разворота dagre положил бы
   * вызывающего ниже вызываемого — и порядок читался бы наоборот.
   */
  for (const edge of edges) g.setEdge(edge.target, edge.source, {}, edge.id);

  dagreLayout(g);

  const positionOf = (id: string): { x: number; y: number } => {
    const point = g.node(id) as { x?: number; y?: number } | undefined;

    return { x: (point?.x ?? 0) - NODE_WIDTH / 2, y: (point?.y ?? 0) - NODE_HEIGHT / 2 };
  };

  return {
    nodes: nodes.map((node) => ({
      id: node.id,
      type: 'step',
      position: positionOf(node.id),
      data: node as unknown as Record<string, unknown>,
    })),
    edges: edges.map((edge) => ({
      id: edge.id,
      source: edge.target,
      target: edge.source,
      type: 'smoothstep',
      className: 'flow__edge',
      markerEnd: { type: 'arrowclosed', width: 12, height: 12 },
    })),
  };
}

function StepNode({ data }: { data: Record<string, unknown> }) {
  const node = data as unknown as PipelineNode;

  return (
    <div className="flow__node" title={`${node.relPath}:${node.fromLine}`}>
      <Handle type="target" position={Position.Bottom} />
      <Handle type="source" position={Position.Top} />
      <span className="flow__node-label">{node.label}</span>
      <span className="flow__node-path">
        {node.relPath.split('/').slice(-2).join('/')}:{node.fromLine}
      </span>
    </div>
  );
}

const NODE_TYPES = { step: StepNode };

/**
 * Слои подписаны по краю: читатель видит, что нижний ряд — фундамент,
 * а не случайно нижние узлы. Подписывать каждый узел незачем.
 */
function Layers({ nodes }: { nodes: PipelineNode[] }) {
  const max = Math.max(...nodes.map((node) => node.layer), 0);
  if (nodes.length === 0) return null;

  return (
    <p className="flow__hint">
      Снизу — самое самодостаточное, выше — то, что на него опирается. Слоёв: {max + 1}, шагов:{' '}
      {nodes.length}. Щёлкните шаг, чтобы открыть файл.
    </p>
  );
}

export function PipelineGraph({ nodes, edges }: { nodes: PipelineNode[]; edges: PipelineEdge[] }) {
  const navigate = useNavigate();
  const laid = useMemo(() => layout(nodes, edges), [nodes, edges]);

  if (nodes.length === 0) return null;

  /** Шаг — это место в коде: клик открывает страницу файла к нужной сущности. */
  const open = (id: string): void => {
    const node = nodes.find((item) => item.id === id);
    if (!node) return;

    navigate(`${routeOf(node.relPath)}#${nodeAnchor(node.label)}`);
  };

  return (
    <div className="flow">
      <Layers nodes={nodes} />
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
