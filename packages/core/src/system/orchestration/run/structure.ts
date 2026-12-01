import type { Component, DependencyGraph, FileNode, Topology } from '../../../types';
import { buildSymbolIndex, type SymbolIndex } from '../../being/symbolIndex';
import { buildDependencyGraph, type GraphBuildResult } from '../../graph/importGraph';
import { computeTopology, indexComponentsByFile } from '../../graph/topology';
import { info, phase, step } from '../../io/logger';
import { saveSnapshot, type RunContext } from './context';

type GraphStats = GraphBuildResult['stats'];

/** Качество графа: сколько рёбер в каком статусе и сколько файлов какой точности. */
type GraphQuality = {
  edgesByStatus: Record<string, number>;
  fidelityStats: Record<string, number>;
};

/** Факты о структуре проекта: всё, что дальше читают фазы, но не меняют. */
export type ProjectStructure = {
  graph: DependencyGraph;
  stats: GraphStats;
  topology: Topology;
  cycles: Component[];
  fileById: Map<string, FileNode>;
  fileByPath: Map<string, FileNode>;
  componentByFile: Map<string, Component>;
  index: SymbolIndex;
};

/**
 * Фаза 2: граф зависимостей — факт, а не суждение — и индекс идентификаторов.
 *
 * Индекс строится здесь, до Инженера: ему нужны объявления того, что он
 * вызывает, иначе он видит `budget.record(...)` без сигнатуры и файла.
 */
export async function mapStructure(run: RunContext): Promise<ProjectStructure> {
  phase(2, 'Граф зависимостей');
  const { graph, stats } = buildDependencyGraph(run.being, run.store, run.syntax);
  const topology = computeTopology(
    run.being.files.map((file) => file.id),
    graph,
  );
  const cycles = topology.components.filter((component) => component.fileIds.length > 1);
  logGraph(stats, topology, cycles);

  const fileById = new Map(run.being.files.map((file) => [file.id, file]));
  const componentByFile = indexComponentsByFile(topology);
  const quality = graphQuality(graph);
  writeTopology(run, { stats, topology, cycles, fileById, quality });
  await saveGraphSnapshot(run, { graph, topology, stats, quality });

  const index = buildIndex(run);
  const fileByPath = new Map(run.being.files.map((file) => [file.relPath, file]));

  return { graph, stats, topology, cycles, fileById, fileByPath, componentByFile, index };
}

function logGraph(stats: GraphStats, topology: Topology, cycles: Component[]): void {
  info(
    `${stats.edges} рёбер из ${stats.filesParsed} файлов, ` +
      `${topology.components.length} компонент, ${topology.layers.length} слоёв, ` +
      `циклов: ${cycles.length}`,
  );
  if (stats.unresolvedRelative > 0) {
    step(`не разрешилось относительных путей: ${stats.unresolvedRelative}`);
  }
}

function graphQuality(graph: DependencyGraph): GraphQuality {
  const edgesByStatus = graph.edges.reduce(
    (counts, edge) => counts.set(edge.status, (counts.get(edge.status) ?? 0) + 1),
    new Map<string, number>(),
  );
  const fidelityStats = [...graph.quality.values()].reduce(
    (counts, meta) => counts.set(meta.fidelity, (counts.get(meta.fidelity) ?? 0) + 1),
    new Map<string, number>(),
  );

  return {
    edgesByStatus: Object.fromEntries(edgesByStatus),
    fidelityStats: Object.fromEntries(fidelityStats),
  };
}

function writeTopology(
  run: RunContext,
  input: {
    stats: GraphStats;
    topology: Topology;
    cycles: Component[];
    fileById: Map<string, FileNode>;
    quality: GraphQuality;
  },
): void {
  const pathsOf = (component: Component): (string | undefined)[] =>
    component.fileIds.map((id) => input.fileById.get(id)?.relPath);

  run.artifacts.write('02-topology', {
    stats: input.stats,
    edgesByStatus: input.quality.edgesByStatus,
    fidelityStats: input.quality.fidelityStats,
    layers: input.topology.layers.map((layer, index) => ({
      layer: index,
      components: layer.map(pathsOf),
    })),
    cycles: input.cycles.map(pathsOf),
  });
}

async function saveGraphSnapshot(
  run: RunContext,
  input: { graph: DependencyGraph; topology: Topology; stats: GraphStats; quality: GraphQuality },
): Promise<void> {
  const { graph, topology } = input;
  const values = {
    files: run.being.files.map((file) => ({
      id: file.id,
      relPath: file.relPath,
      contentHash: run.store.load(file)?.contentHash,
    })),
    edges: graph.edges.map((edge) => `${edge.from}->${edge.to}:${edge.status}`),
  };

  await saveSnapshot(
    run,
    'graph',
    { values, rules: 'importGraph.v1' },
    {
      edges: graph.edges,
      quality: [...graph.quality.entries()],
      topology: { layers: topology.layers, components: topology.components },
      stats: input.stats,
      ...input.quality,
    },
  );
}

function buildIndex(run: RunContext): SymbolIndex {
  const index = buildSymbolIndex(run.being, run.store, {
    usageLimit: run.config.inquiryUsageLimit,
  });
  step(`индекс идентификаторов: ${index.declarations.size} объявленных имён`);

  return index;
}

/** Пути файлов компоненты; неизвестный id остаётся как есть — так его видно. */
export function pathsOfComponent(component: Component, fileById: Map<string, FileNode>): string[] {
  return component.fileIds.map((id) => fileById.get(id)?.relPath ?? id);
}
