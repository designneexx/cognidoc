import ForceGraph3D from '3d-force-graph';
import * as THREE from 'three';
import { useEffect, useMemo, useRef } from 'react';
import type { CategoryGraph, GraphNode } from '../docs/categoryGraph';
import { DOC } from '../docs/doc';

type Graph3DNode = {
  id: string;
  label: string;
  kind: GraphNode['kind'];
  category?: string;
  relPath?: string;
  name?: string;
  owner?: string;
  line?: number;
  lines: number;
  dependencies: number;
  risk: number;
  color: string;
  size: number;
};

type Graph3DLink = {
  source: string | Graph3DNode;
  target: string | Graph3DNode;
  kind: CategoryGraph['edges'][number]['kind'];
};

type GraphData = { nodes: Graph3DNode[]; links: Graph3DLink[] };

type ForceGraphApi = {
  graphData(data: GraphData): ForceGraphApi;
  width(value: number): ForceGraphApi;
  height(value: number): ForceGraphApi;
  nodeId(value: string): ForceGraphApi;
  nodeLabel(value: (node: Graph3DNode) => string): ForceGraphApi;
  nodeVal(value: (node: Graph3DNode) => number): ForceGraphApi;
  nodeColor(value: (node: Graph3DNode) => string): ForceGraphApi;
  nodeThreeObject(value: (node: Graph3DNode) => THREE.Object3D): ForceGraphApi;
  linkColor(value: (link: Graph3DLink) => string): ForceGraphApi;
  linkOpacity(value: number): ForceGraphApi;
  linkDirectionalArrowLength(value: number): ForceGraphApi;
  linkDirectionalArrowRelPos(value: number): ForceGraphApi;
  onNodeClick(value: (node: Graph3DNode) => void): ForceGraphApi;
  backgroundColor(value: string): ForceGraphApi;
  showNavInfo(value: boolean): ForceGraphApi;
  enableNodeDrag(value: boolean): ForceGraphApi;
  _destructor(): void;
};

function scoreColor(score: number): string {
  const hue = 0.34 * (1 - Math.max(0, Math.min(1, score)));
  return `hsl(${Math.round(hue * 360)} 76% 48%)`;
}

export function getRiskColor(risk: number): string {
  // Ограничиваем значение в диапазоне [0, 1]
  const t = Math.min(1, Math.max(0, risk));

  // Опорные цвета (зелёный → жёлтый → оранжевый → красный)
  const stops = [
    { pos: 0.0, rgb: [0x39, 0xb9, 0x80] }, // #39b980 — зелёный
    { pos: 0.5, rgb: [0xe4, 0xcf, 0x46] }, // #e4cf46 — жёлтый
    { pos: 0.75, rgb: [0xed, 0x87, 0x3d] }, // #ed873d — оранжевый
    { pos: 1.0, rgb: [0xe3, 0x4b, 0x4b] }, // #e34b4b — красный
  ];

  // Находим нужный отрезок между опорными цветами
  let i = 0;
  while (i < stops.length - 2 && t > stops[i + 1]!.pos) {
    i++;
  }

  const from = stops[i]!;
  const to = stops[i + 1]!;

  // Локальная позиция внутри отрезка (0..1)
  const local = (t - from.pos) / (to.pos - from.pos);

  // Интерполяция по каждому каналу
  const rgb = from.rgb.map((channel, idx) =>
    Math.round(channel + (to.rgb[idx]! - channel) * local)
  );

  // Преобразуем в HEX
  return (
    '#' +
    rgb.map((c) => c.toString(16).padStart(2, '0')).join('')
  );
}

function relative(value: number, maximum: number): number {
  return maximum > 0 ? Math.log1p(value) / Math.log1p(maximum) : 0;
}

function makeGraphData(graph: CategoryGraph): GraphData {
  const nodeStats = graph.nodes.map((node) => {
    const edges = graph.edges.filter((edge) => edge.source === node.id || edge.target === node.id);
    const incoming = graph.edges.filter((edge) => edge.target === node.id).length;
    const outgoing = graph.edges.filter((edge) => edge.source === node.id).length;
    const pageNode = node.relPath
      ? DOC?.pages[node.relPath]?.nodes.find(
          (item) => item.name === node.name && item.owner === node.owner,
        )
      : undefined;
    const lines = pageNode ? Math.max(1, pageNode.toLine - pageNode.fromLine + 1) : 1;
    const dependencies = Math.max(outgoing, pageNode?.dependencies.length ?? 0);

    return { node, incoming, outgoing, edges, lines, dependencies };
  });
  const maxLines = Math.max(1, ...nodeStats.map((item) => item.lines));
  const maxDependencies = Math.max(1, ...nodeStats.map((item) => item.dependencies));
  const maxIncoming = Math.max(1, ...nodeStats.map((item) => item.incoming));

  const nodes = nodeStats.map(({ node, incoming, outgoing, lines, dependencies }) => {
    const codeComplexity = relative(lines, maxLines) * 0.65 + relative(dependencies, maxDependencies) * 0.35;
    const criticality = relative(incoming, maxIncoming);
    const risk = codeComplexity * 0.65 + criticality * 0.35;
    const size = Math.min(9, 2.5 + Math.sqrt(lines) * 0.45 + Math.sqrt(incoming + outgoing) * 0.65);

    console.log('risk', risk);

    return {
      id: node.id,
      label: node.label,
      kind: node.kind,
      ...(node.category ? { category: node.category } : {}),
      ...(node.relPath ? { relPath: node.relPath } : {}),
      ...(node.name ? { name: node.name } : {}),
      ...(node.owner ? { owner: node.owner } : {}),
      ...(node.line ? { line: node.line } : {}),
      lines,
      dependencies,
      risk,
      color: getRiskColor(risk),
      size,
    } satisfies Graph3DNode;
  });

  return {
    nodes,
    links: graph.edges.map((edge) => ({
      source: edge.source,
      target: edge.target,
      kind: edge.kind,
    })),
  };
}

export function ThreeCategoryGraph({
  graph,
  onNodeClick,
}: {
  graph: CategoryGraph;
  onNodeClick: (node: Graph3DNode) => void;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const onNodeClickRef = useRef(onNodeClick);
  const data = useMemo(() => makeGraphData(graph), [graph]);
  onNodeClickRef.current = onNodeClick;

  console.log('????');

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return undefined;

    const styles = getComputedStyle(document.documentElement);
    const colorFor = (property: string, fallback: string): string =>
      styles.getPropertyValue(property).trim() || fallback;
    const instance = new ForceGraph3D(container) as unknown as ForceGraphApi;

    instance
      .graphData(data)
      .nodeId('id')
      .nodeLabel(
        (node) =>
          `${node.label}\n${node.kind} · ${node.lines} строк · ${node.dependencies} зависимостей · риск ${Math.round(node.risk * 100)}%`,
      )
      .nodeVal((node) => node.size)
      .nodeColor((node) => node.color)
      .nodeThreeObject((node) => {
        const radius = node.size;
        const geometry =
          node.kind === 'category'
            ? new THREE.OctahedronGeometry(radius, 0)
            : new THREE.SphereGeometry(radius, 16, 12);
        const material = new THREE.MeshStandardMaterial({
          color: node.color,
          roughness: 0.5,
          metalness: 0.12,
        });
        return new THREE.Mesh(geometry, material);
      })
      .linkColor((link) => {
        console.log('link',link);
        if (link.kind === 'outer') return colorFor('--edge-outer', '#a371f7');
        if (link.kind === 'incoming') return colorFor('--edge-incoming', '#3fb950');
        const source = typeof link.source === 'string' ? undefined : link.source;
        return source?.color ?? colorFor('--muted', '#8b949e');
      })
      .linkOpacity(0.65)
      .linkDirectionalArrowLength(2.5)
      .linkDirectionalArrowRelPos(0.6)
      .onNodeClick((node) => onNodeClickRef.current(node))
      .backgroundColor(colorFor('--bg', '#0d1117'))
      .showNavInfo(false)
      .enableNodeDrag(true);

      console.log('data',data);

    const resize = (): void => {
      const bounds = container.getBoundingClientRect();
      if (bounds.width > 0 && bounds.height > 0) {
        instance.width(bounds.width).height(bounds.height);
      }
    };
    const observer = new ResizeObserver(resize);
    observer.observe(container);
    resize();

    return () => {
      observer.disconnect();
      instance._destructor();
    };
  }, [data]);

  return (
    <div
      ref={containerRef}
      className="cat3d__canvas"
      role="img"
      aria-label="Интерактивный трёхмерный граф сущностей и связей категории"
    />
  );
}
