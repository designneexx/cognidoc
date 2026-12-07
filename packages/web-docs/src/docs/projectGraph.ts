import type { Documentation, DocNode, DocPage } from './doc';

export type ProjectGraphLevel = 'packages' | 'files' | 'entities';
export type ProjectGraphNodeKind = 'package' | 'file' | 'entity';

export type ProjectGraphNode = {
  id: string;
  label: string;
  kind: ProjectGraphNodeKind;
  icon: 'Package' | 'FileCode2' | 'Braces';
  packagePath: string;
  relPath?: string;
  name?: string;
  owner?: string;
  detail?: string;
  lines: number;
  dependencies: number;
  risk: number;
  color: string;
  size: number;
  layer: number;
  expandable: boolean;
};

export type ProjectGraphEdge = {
  source: string;
  target: string;
  kind: 'dependency';
};

export type ProjectGraph = { nodes: ProjectGraphNode[]; edges: ProjectGraphEdge[] };

function parentPath(path: string): string {
  const index = path.lastIndexOf('/');
  return index < 0 ? '' : path.slice(0, index);
}

function packageId(path: string): string {
  return `package:${path || '.'}`;
}

function fileId(path: string): string {
  return `file:${path}`;
}

function entityId(path: string, node: Pick<DocNode, 'name' | 'owner'>): string {
  return `entity:${path}::${node.owner ?? ''}::${node.name}`;
}

function packageRoots(pages: Record<string, DocPage>): string[] {
  return Object.keys(pages)
    .filter((path) => path === 'package.json' || path.endsWith('/package.json'))
    .map(parentPath)
    .sort((left, right) => left.localeCompare(right));
}

function packageOf(relPath: string, roots: string[]): string {
  return roots
    .filter((root) => !root || relPath.startsWith(`${root}/`))
    .sort((left, right) => right.length - left.length)[0] ?? '';
}

function linesOf(page: DocPage): number {
  return Math.max(1, ...page.nodes.map((node) => node.toLine), 1);
}

function riskColor(risk: number): string {
  const value = Math.max(0, Math.min(1, risk));
  const stops = [
    { at: 0, rgb: [0x39, 0xb9, 0x80] },
    { at: 0.5, rgb: [0xe4, 0xcf, 0x46] },
    { at: 0.75, rgb: [0xed, 0x87, 0x3d] },
    { at: 1, rgb: [0xe3, 0x4b, 0x4b] },
  ];
  let index = 0;
  while (index < stops.length - 2 && value > stops[index + 1]!.at) index++;
  const from = stops[index]!;
  const to = stops[index + 1]!;
  const ratio = (value - from.at) / (to.at - from.at);
  return `#${from.rgb.map((channel, i) =>
    Math.round(channel + (to.rgb[i]! - channel) * ratio).toString(16).padStart(2, '0'),
  ).join('')}`;
}

function relative(value: number, maximum: number): number {
  return maximum > 0 ? Math.log1p(value) / Math.log1p(maximum) : 0;
}

function layersOf(ids: string[], edges: ProjectGraphEdge[]): Map<string, number> {
  const incoming = new Map(ids.map((id) => [id, 0]));
  const outgoing = new Map(ids.map((id) => [id, [] as string[]]));
  for (const edge of edges) {
    incoming.set(edge.target, (incoming.get(edge.target) ?? 0) + 1);
    outgoing.get(edge.source)?.push(edge.target);
  }

  const ready = ids.filter((id) => incoming.get(id) === 0).sort();
  const layers = new Map(ids.map((id) => [id, 0]));
  const placed = new Set<string>();
  while (ready.length) {
    const source = ready.shift()!;
    if (placed.has(source)) continue;
    placed.add(source);
    for (const target of (outgoing.get(source) ?? []).sort()) {
      layers.set(target, Math.max(layers.get(target) ?? 0, (layers.get(source) ?? 0) + 1));
      incoming.set(target, (incoming.get(target) ?? 1) - 1);
      if (incoming.get(target) === 0) {
        ready.push(target);
        ready.sort();
      }
    }
  }

  // Циклы сохраняются как есть; фиктивные рёбра для раскладки не добавляются.
  const cycleLayer = Math.max(0, ...layers.values()) + 1;
  for (const id of ids) if (!placed.has(id)) layers.set(id, cycleLayer);
  return layers;
}

/** Создаёт только запрошенный уровень: сущности не создаются до раскрытия. */
export function buildProjectGraph(
  doc: Documentation,
  options: { level?: ProjectGraphLevel; packagePath?: string; relPath?: string } = {},
): ProjectGraph {
  const level: ProjectGraphLevel = options.level ?? 'packages';
  const pages = Object.values(doc.pages).sort((a, b) => a.relPath.localeCompare(b.relPath));
  const roots = packageRoots(doc.pages);
  const pagesByPackage = new Map<string, DocPage[]>();
  for (const page of pages) {
    const root = packageOf(page.relPath, roots);
    pagesByPackage.set(root, [...(pagesByPackage.get(root) ?? []), page]);
  }

  const packagePaths = [...pagesByPackage.keys()].sort();
  const visiblePackage = options.packagePath;
  const visibleFile = options.relPath;
  const nodes: ProjectGraphNode[] = [];
  const edges: ProjectGraphEdge[] = [];
  const visibleFileIds = new Map<string, string>();
  const entityTargets = new Map<string, string>();
  const addNode = (node: ProjectGraphNode): void => { nodes.push(node); };
  const addEdge = (source: string | undefined, target: string | undefined): void => {
    if (!source || !target || source === target) return;
    if (!edges.some((edge) => edge.source === source && edge.target === target)) {
      edges.push({ source, target, kind: 'dependency' });
    }
  };

  for (const root of packagePaths) {
    const packagePages = pagesByPackage.get(root) ?? [];
    const id = packageId(root);
    const isExpanded = level !== 'packages' && root === visiblePackage;
    if (!isExpanded || (level as ProjectGraphLevel) === 'packages') {
      const lineCount = packagePages.reduce((sum, page) => sum + linesOf(page), 0);
      const dependencies = packagePages.reduce((sum, page) => sum + (page.dependsOn?.length ?? 0), 0);
      addNode({
        id,
        label: root || doc.project,
        kind: 'package',
        icon: 'Package',
        packagePath: root,
        lines: lineCount,
        dependencies,
        risk: 0,
        color: riskColor(0),
        size: Math.min(12, 3 + Math.sqrt(lineCount) * 0.08 + Math.sqrt(dependencies) * 0.45),
        layer: 0,
        expandable: packagePages.some((page) => page.nodes.length > 0),
      });
      for (const page of packagePages) visibleFileIds.set(page.relPath, id);
      continue;
    }

    for (const page of packagePages) {
      const expandEntities = level === 'entities' && page.relPath === visibleFile;
      if (expandEntities) {
        for (const node of page.nodes) {
          const idForEntity = entityId(page.relPath, node);
          entityTargets.set(`${page.relPath}::${node.name}`, idForEntity);
          addNode({
            id: idForEntity,
            label: node.owner ? `${node.owner}.${node.name}` : node.name,
            kind: 'entity',
            icon: 'Braces',
            packagePath: root,
            relPath: page.relPath,
            name: node.name,
            ...(node.owner ? { owner: node.owner } : {}),
            detail: node.detail || node.description,
            lines: Math.max(1, node.toLine - node.fromLine + 1),
            dependencies: node.dependencies.length,
            risk: 0,
            color: riskColor(0),
            size: 3,
            layer: 0,
            expandable: false,
          });
        }
        visibleFileIds.set(page.relPath, fileId(page.relPath));
        addNode({
          id: fileId(page.relPath),
          label: page.relPath,
          kind: 'file',
          icon: 'FileCode2',
          packagePath: root,
          relPath: page.relPath,
          detail: page.purpose,
          lines: linesOf(page),
          dependencies: page.dependsOn?.length ?? 0,
          risk: 0,
          color: riskColor(0),
          size: 3,
          layer: 0,
          expandable: false,
        });
        continue;
      }

      const idForFile = fileId(page.relPath);
      visibleFileIds.set(page.relPath, idForFile);
      addNode({
        id: idForFile,
        label: page.relPath,
        kind: 'file',
        icon: 'FileCode2',
        packagePath: root,
        relPath: page.relPath,
        detail: page.purpose,
        lines: linesOf(page),
        dependencies: page.dependsOn?.length ?? 0,
        risk: 0,
        color: riskColor(0),
        size: 3,
        layer: 0,
        expandable: page.nodes.length > 0,
      });
    }
  }

  // Описанные зависимости отображаются между текущими агрегатами или файлами.
  for (const page of pages) {
    const source = visibleFileIds.get(page.relPath);
    for (const dependency of page.dependsOn ?? []) {
      addEdge(source, visibleFileIds.get(dependency.relPath));
    }
  }

  if (level === 'entities' && visibleFile) {
    const page = doc.pages[visibleFile];
    for (const node of page?.nodes ?? []) {
      const source = entityTargets.get(`${visibleFile}::${node.name}`);
      for (const relation of node.dependencies) {
        const target = entityTargets.get(`${relation.relPath}::${relation.name}`)
          ?? visibleFileIds.get(relation.relPath);
        addEdge(source, target);
      }
    }
  }

  const ids = nodes.map((node) => node.id);
  const layers = layersOf(ids, edges);
  const maxLines = Math.max(1, ...nodes.map((node) => node.lines));
  const maxDependencies = Math.max(1, ...nodes.map((node) => node.dependencies));
  for (const node of nodes) {
    node.layer = layers.get(node.id) ?? 0;
    node.risk = relative(node.lines, maxLines) * 0.65
      + relative(node.dependencies, maxDependencies) * 0.35;
    node.color = riskColor(node.risk);
    node.size = Math.min(12, 2.5 + Math.sqrt(node.lines) * 0.08
      + Math.sqrt(node.dependencies) * 0.65);
  }

  return { nodes, edges };
}
