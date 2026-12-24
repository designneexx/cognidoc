import type { AtomicNode, NodeGraph } from '@cognidoc/contracts';
import { deepLinks } from '@cognidoc/contracts/deep-node';
import { nodeTitle, type Documentation } from '../docs/doc';
import { dependencyVolumes, ownCodeLines } from './graphVolume';

export type ProjectItem = {
  id: string;
  label: string;
  path: string;
  kind: 'project' | 'package' | 'file' | 'entity';
  entity?: AtomicNode;
  description?: string;
  ownLines: number;
  estimated: boolean;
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
    ownLines: 0,
    estimated: false,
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

const fileSizes = new WeakMap<Documentation, ReadonlyMap<string, number>>();
const isFile = (n: AtomicNode) => n.kind === 'файл' || n.kind === 'file';

/** Вики использует только собственные размеры файлов. Пересекающиеся
 * диапазоны объявлений нельзя складывать для оценки длины файла. */
export function fileCodeLines(doc: Documentation): ReadonlyMap<string, number> {
  const cached = fileSizes.get(doc);
  if (cached) return cached;
  const sizes = new Map<string, number>();
  const exact = new Map<string, number>();
  for (const page of Object.values(doc.pages)) {
    for (const node of page.nodes ?? []) {
      sizes.set(page.relPath, Math.max(sizes.get(page.relPath) ?? 0, node.toLine));
    }
  }
  const graph = doc.nodeGraph;
  if (graph)
    for (const n of graph.nodes) {
      if (n.external || n.projectId !== graph.projectId) continue;
      if (isFile(n) && n.codeLines !== undefined) exact.set(n.relPath, n.codeLines);
      else sizes.set(n.relPath, Math.max(sizes.get(n.relPath) ?? 0, n.toLine));
    }
  for (const [path, lines] of exact) sizes.set(path, lines);
  fileSizes.set(doc, sizes);
  return sizes;
}

/** Файл принадлежит ближайшему пакету. Вне вложенных пакетов он виден в корне. */
export function projectTree(doc: Documentation & { nodeGraph: NodeGraph }) {
  const graph = doc.nodeGraph;
  const root = item('project', 'project', doc.project, '');
  const local = graph.nodes.filter((node) => !node.external && node.projectId === graph.projectId);
  const paths = [...new Set(local.map((node) => node.relPath))].sort();
  const boundaries = new Set(paths.filter((path) => manifest.test(path)).map(dirname));
  const packages = new Map<string, ProjectItem>();
  const files = new Map<string, ProjectItem>();
  const sizes = fileCodeLines(doc);
  for (const path of paths) {
    let dir = dirname(path);
    while (dir && !boundaries.has(dir)) dir = dirname(dir);
    let group = packages.get(dir);
    if (!group) {
      const label = dir ? dir.slice(dir.lastIndexOf('/') + 1) : 'Корень галактики';
      group = item('package', 'package:' + dir, label, dir, root);
      packages.set(dir, group);
    }
    const file = item('file', 'file:' + path, path.slice(path.lastIndexOf('/') + 1), path, group);
    file.description = doc.pages[path]?.purpose;
    file.ownLines = sizes.get(path) ?? 0;
    file.estimated = true;
    files.set(path, file);
  }
  root.children.sort((a, b) => a.path.localeCompare(b.path));
  const descriptions = new Map(graph.documentation.map((d) => [d.id, d.description]));
  const byId = new Map<string, ProjectItem>();
  const entities: ProjectItem[] = [];
  for (const node of local) {
    const file = files.get(node.relPath)!;
    if (isFile(node)) {
      file.estimated = node.codeLines === undefined;
      byId.set(node.id, file);
      continue;
    }
    if (node.role === 'excluded') continue;
    const entry = item('entity', 'entity:' + node.id, nodeTitle(node), node.relPath, file);
    entry.entity = node;
    entry.ownLines = ownCodeLines(node);
    entry.estimated = node.codeLines === undefined;
    entry.description = descriptions.get(node.id) || node.declaration;
    byId.set(node.id, entry);
    entities.push(entry);
  }
  for (const file of files.values()) {
    file.children.sort((a, b) => a.entity!.fromLine - b.entity!.fromLine);
    file.parent!.ownLines += file.ownLines;
    root.ownLines += file.ownLines;
    root.estimated ||= file.estimated;
  }
  root.lines = root.ownLines;

  // Проецируем разрешённые связи на видимые уровни. contains задаёт вложенность.
  function connect(from: string, to: string | undefined) {
    const source = byId.get(from);
    const target = to && byId.get(to);
    if (!source || !target || source === target) return;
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
  // Те же связи объявлений, что в глубоком разборе, включая типы полей.
  // Пакеты, файлы и объявления образуют независимые уровни подсчёта.
  for (const { from, to } of deepLinks(graph)) {
    byId.get(from)!.dependencies.add(byId.get(to)!.id);
    connect(from, to);
  }
  const entries = [...packages.values(), ...files.values(), ...entities];
  // Для пакета начинаем со всех его файлов. Переход на соседний пакет целиком
  // добавил бы и его несвязанные файлы, в том числе обратных потребителей.
  const totals = dependencyVolumes(
    entries.map(({ id, kind, children, ownLines, dependencies, estimated }) =>
      kind === 'package'
        ? { id, lines: 0, dependencies: children.map((f) => f.id) }
        : { id, lines: ownLines, dependencies, estimated },
    ),
  );
  for (const entry of entries) {
    const volume = totals.get(entry.id)!;
    entry.lines = volume.lines;
    entry.estimated = volume.estimated;
  }
  return {
    root,
    files: files.size,
    entities: entities.length,
    entries,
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
