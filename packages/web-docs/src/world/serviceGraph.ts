import { dependencyVolumes, volumeRatio } from '../components/graphVolume';
import type { ProjectItem } from '../components/projectGraphModel';
import type { Coverage, Participant } from './api';
import { serviceLayout } from './serviceLayout';

export type Service = Participant & {
  generation?: string;
  generatedAt?: string;
  purpose?: string;
  files?: number;
  nodes?: number;
  ownLines?: number;
  estimated?: boolean;
  hasGraph?: boolean;
  error?: string;
};
export type Proof = {
  kind: 'import' | 'package' | 'http';
  path: string;
  line?: number;
  nodeId?: string;
  typeOnly?: boolean;
  reference: string;
};
export type ServiceEdge = { from: string; to: string; evidence: Proof[] };
export type GraphSnapshot = Coverage & {
  universe: string;
  galaxies: Service[];
  edges: ServiceEdge[];
};
export type ServiceItem = ProjectItem & { service: Service; ratio: number };

export function proofLabel(proof: Proof) {
  if (proof.kind === 'http') return 'HTTP';
  if (proof.kind === 'package') return 'Пакет';
  return proof.typeOnly ? 'Импорт типов' : 'Импорт';
}
export function evidenceLabel(edge: ServiceEdge) {
  return [...new Set(edge.evidence.map(proofLabel))].join(' · ');
}

export function serviceGraph(snapshot: GraphSnapshot) {
  const services = new Map<string, ServiceItem>();
  for (const service of snapshot.galaxies) {
    const { galaxyName: id } = service;
    services.set(id, {
      service,
      id,
      label: id,
      path: '',
      kind: 'project',
      children: [],
      dependencies: new Set(),
      ownLines: service.ownLines ?? 0,
      estimated: !!service.estimated || service.ownLines === undefined || !!service.error,
      lines: 0,
      ratio: 0,
      description: service.purpose,
    });
  }
  const edges = snapshot.edges.filter((edge) => {
    const from = services.get(edge.from);
    if (!from || !services.has(edge.to) || edge.from === edge.to) return false;
    from.dependencies.add(edge.to);
    return true;
  });
  const galaxies = [...services.values()];
  const volumes = dependencyVolumes(
    galaxies.map((galaxy) => ({
      id: galaxy.id,
      lines: galaxy.ownLines,
      estimated: galaxy.estimated,
      dependencies: galaxy.dependencies,
    })),
  );
  const maximum = Math.max(...Array.from(volumes.values(), (v) => v.lines), 0);
  for (const item of galaxies) {
    const { lines, estimated } = volumes.get(item.id)!;
    item.lines = lines;
    item.estimated = estimated;
    item.ratio = volumeRatio(lines, maximum);
  }
  const root: ProjectItem = {
    kind: 'project',
    id: '',
    label: snapshot.universe,
    path: '',
    ownLines: 0,
    lines: 0,
    estimated: snapshot.partial,
    children: galaxies,
    dependencies: new Set(),
  };
  return { services, galaxies, edges, root, positions: serviceLayout(galaxies) };
}
export type ServiceGraph = ReturnType<typeof serviceGraph>;
