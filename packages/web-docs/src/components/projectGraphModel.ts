import type { AtomicNode, NodeGraph } from '@cognidoc/contracts';
import { nodeTitle, type Documentation } from '../docs/doc';

export type ProjectItem = {
  id: string;
  label: string;
  path: string;
  kind: 'project' | 'package' | 'file' | 'entity';
  entity?: AtomicNode;
  description?: string;
  lines: number;
  parent?: ProjectItem;
  children: ProjectItem[];
  dependencies: Set<string>;
};

function item(
  kind: ProjectItem['kind'],
  id: string,
  label: string,
  path: string,
  parent?: ProjectItem,
): ProjectItem {
  const next: ProjectItem = {
    id,
    label,
    path,
    kind,
    parent,
    children: [],
    dependencies: new Set(),
    lines: 0,
  };
  parent?.children.push(next);
  return next;
}

function dirname(path: string) {
  return path.slice(0, Math.max(0, path.lastIndexOf('/')));
}

const manifest =
  /(^|\/)(package\.json|pyproject\.toml|Cargo\.toml|go\.mod|pom\.xml|build\.gradle(?:\.kts)?|composer\.json|Gemfile|[^/]+\.csproj)$/;

/** Файл принадлежит ближайшему пакету. Вне вложенных пакетов он виден в корне. */
export function projectTree(doc: Documentation & { nodeGraph: NodeGraph }) {
  const graph = doc.nodeGraph;
  const root = item('project', 'project', doc.project, '');
  const local = graph.nodes.filter((node) => !node.external && node.projectId === graph.projectId);
  const paths = [...new Set(local.map((node) => node.relPath))].sort();
  const boundaries = new Set(paths.filter((path) => manifest.test(path)).map(dirname));
  const packages = new Map<string, ProjectItem>();
  const files = new Map<string, ProjectItem>();
  for (const path of paths) {
    let dir = dirname(path);
    while (dir && !boundaries.has(dir)) dir = dirname(dir);
    let group = packages.get(dir);
    if (!group) {
      const label = dir ? dir.slice(dir.lastIndexOf('/') + 1) : 'Корень проекта';
      group = item('package', 'package:' + dir, label, dir, root);
      packages.set(dir, group);
    }
    const file = item('file', 'file:' + path, path.slice(path.lastIndexOf('/') + 1), path, group);
    file.description = doc.pages[path]?.purpose;
    files.set(path, file);
  }
  root.children.sort((a, b) => a.path.localeCompare(b.path));
  const descriptions = new Map(graph.documentation.map((d) => [d.id, d.description]));
  const byId = new Map<string, ProjectItem>();
  const entities: ProjectItem[] = [];
  for (const node of local) {
    const file = files.get(node.relPath)!;
    file.lines = Math.max(file.lines, node.toLine);
    if (node.kind === 'файл' || node.kind === 'file') {
      byId.set(node.id, file);
      continue;
    }
    if (node.role === 'excluded') continue;
    const entry = item('entity', 'entity:' + node.id, nodeTitle(node), node.relPath, file);
    entry.entity = node;
    entry.lines = Math.max(1, node.toLine - node.fromLine + 1);
    entry.description = descriptions.get(node.id) || node.declaration;
    byId.set(node.id, entry);
    entities.push(entry);
  }
  for (const file of files.values()) {
    file.children.sort((a, b) => a.entity!.fromLine - b.entity!.fromLine);
    file.parent!.lines += file.lines;
    root.lines += file.lines;
  }

  // Проецируем разрешённые связи на видимые уровни. contains задаёт вложенность.
  function connect(from: string, to: string | undefined) {
    const source = byId.get(from);
    const target = to && byId.get(to);
    if (!source || !target || source === target) return;
    if (source.kind === 'entity' && target.kind === 'entity') source.dependencies.add(target.id);
    const a = files.get(source.path)!;
    const b = files.get(target.path)!;
    if (a === b) return;
    a.dependencies.add(b.id);
    if (a.parent !== b.parent) a.parent!.dependencies.add(b.parent!.id);
  }
  for (const edge of graph.explicit) {
    if (edge.kind === 'contains') continue;
    if (edge.status === 'resolved') connect(edge.from, edge.to);
    for (const binding of edge.bindings ?? [])
      if (binding.status === 'resolved') connect(edge.from, binding.to);
  }
  return {
    root,
    files: files.size,
    entities: entities.length,
    entries: [...packages.values(), ...files.values(), ...entities],
  };
}

export function searchProject(entries: ProjectItem[], query: string) {
  const term = query.trim().toLowerCase().replaceAll('\\', '/');
  const names: ProjectItem[] = [];
  const paths: ProjectItem[] = [];
  for (const entry of entries) {
    if (entry.label.toLowerCase().includes(term)) names.push(entry);
    else if (entry.path.toLowerCase().includes(term)) paths.push(entry);
  }
  return names.concat(paths);
}

/** Выбор в списке и на графе даёт один и тот же результат. */
export function openItem(selected: ProjectItem) {
  return selected.entity
    ? { level: selected.parent!, selected }
    : { level: selected, selected: undefined };
}

export function trail(level: ProjectItem): ProjectItem[] {
  const result: ProjectItem[] = [];
  for (let current: ProjectItem | undefined = level; current; current = current.parent)
    result.unshift(current);
  return result;
}
