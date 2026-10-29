import type { Being, DependencyEdge, DependencyGraph, FileNode } from '../../types';
import { FileStore } from '../being/fileStore';
import { extractImports, type RawImport } from './adapters';

/**
 * SystemModel. Сборка графа зависимостей.
 *
 * Правило одно: ребро появляется только если спецификатор разрешился
 * в реально существующий узел Бытия. Всё, что не разрешилось, уходит
 * во внешние зависимости или в отчёт о нерезолвленном — но не в граф.
 * Граф не содержит ни одного файла, которого нет на диске.
 */

const RESOLVE_EXTENSIONS = [
  '.ts',
  '.tsx',
  '.d.ts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.mts',
  '.cts',
  '.py',
  '.go',
  '.java',
  '.kt',
  '.rs',
  '.rb',
  '.php',
  '.cs',
  '.json',
  '.vue',
  '.svelte',
];

const INDEX_NAMES = ['index', 'mod', '__init__', 'main'];

/** Корни, от которых часто пишут «абсолютные» внутренние импорты. */
const SOURCE_ROOTS = ['', 'src/', 'lib/', 'app/', 'source/', 'internal/', 'pkg/'];

function normalize(path: string): string {
  const parts: string[] = [];
  for (const segment of path.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') parts.pop();
    else parts.push(segment);
  }
  return parts.join('/');
}

function dirnameOf(relPath: string): string {
  const index = relPath.lastIndexOf('/');
  return index === -1 ? '' : relPath.slice(0, index);
}

type Index = {
  byPath: Map<string, FileNode>;
  /** Каталог → файлы в нём. Нужен для Go: там импортируют пакет, то есть каталог. */
  byDir: Map<string, FileNode[]>;
};

function buildIndex(files: FileNode[]): Index {
  const byPath = new Map<string, FileNode>();
  const byDir = new Map<string, FileNode[]>();

  for (const file of files) {
    byPath.set(file.relPath, file);
    const dir = dirnameOf(file.relPath);
    const bucket = byDir.get(dir);
    if (bucket) bucket.push(file);
    else byDir.set(dir, [file]);
  }

  return { byPath, byDir };
}

/** Кандидаты на один базовый путь: как есть, с расширениями, как каталог с индексом. */
function candidatesFor(base: string): string[] {
  const candidates = [base];
  for (const ext of RESOLVE_EXTENSIONS) candidates.push(base + ext);
  for (const indexName of INDEX_NAMES) {
    for (const ext of RESOLVE_EXTENSIONS) candidates.push(`${base}/${indexName}${ext}`);
  }
  return candidates;
}

/** Питоновский `..pkg.mod` в путь. Ведущие точки — уровни вверх. */
function pythonRelativeToPath(specifier: string, fromDir: string): string {
  const leadingDots = /^\.+/.exec(specifier)?.[0].length ?? 0;
  const rest = specifier.slice(leadingDots).replace(/\./g, '/');
  const up = '../'.repeat(Math.max(0, leadingDots - 1));
  return normalize(`${fromDir}/${up}${rest}`);
}

function resolveOne(
  raw: RawImport,
  from: FileNode,
  index: Index,
): { fileIds: string[]; external: boolean } {
  const fromDir = dirnameOf(from.relPath);

  // 1. Относительный путь — самый надёжный случай.
  if (raw.kind === 'relative') {
    const base =
      from.ext === '.py' && raw.specifier.startsWith('.')
        ? pythonRelativeToPath(raw.specifier, fromDir)
        : normalize(`${fromDir}/${raw.specifier}`);

    for (const candidate of candidatesFor(base)) {
      const hit = index.byPath.get(candidate);
      if (hit && hit.id !== from.id) return { fileIds: [hit.id], external: false };
    }

    // Rust: `mod scanner;` — либо scanner.rs рядом, либо scanner/mod.rs.
    return { fileIds: [], external: false };
  }

  // 2. Не относительный: возможно, это внутренний путь от корня исходников.
  //    Точки и обратные слэши приводим к слэшам — так java/c#/python
  //    попадают в ту же схему, что и остальные.
  const asPath = raw.specifier.replace(/[.\\]/g, '/').replace(/^\/+/, '');

  for (const root of SOURCE_ROOTS) {
    for (const candidate of candidatesFor(normalize(root + asPath))) {
      const hit = index.byPath.get(candidate);
      if (hit && hit.id !== from.id) return { fileIds: [hit.id], external: false };
    }
  }

  // 3. Хвостовое совпадение: Go импортирует пакет вместе с доменом модуля
  //    ("example.com/proj/internal/scan"), внутри проекта существует только хвост.
  const segments = asPath.split('/').filter(Boolean);
  for (let start = 1; start < segments.length; start++) {
    const tail = segments.slice(start).join('/');

    const dirFiles = index.byDir.get(tail);
    if (dirFiles && dirFiles.length > 0) {
      const ids = dirFiles.filter((file) => file.id !== from.id).map((file) => file.id);
      if (ids.length > 0) return { fileIds: ids, external: false };
    }

    for (const candidate of candidatesFor(tail)) {
      const hit = index.byPath.get(candidate);
      if (hit && hit.id !== from.id) return { fileIds: [hit.id], external: false };
    }
  }

  return { fileIds: [], external: true };
}

export type GraphBuildResult = {
  graph: DependencyGraph;
  stats: {
    filesParsed: number;
    edges: number;
    externalRefs: number;
    unresolvedRelative: number;
  };
};

export function buildDependencyGraph(being: Being, store: FileStore): GraphBuildResult {
  const index = buildIndex(being.files);

  const edges: DependencyEdge[] = [];
  const dependencies = new Map<string, Set<string>>();
  const dependents = new Map<string, Set<string>>();
  const externals = new Map<string, string[]>();

  let filesParsed = 0;
  let externalRefs = 0;
  let unresolvedRelative = 0;

  for (const file of being.files) {
    dependencies.set(file.id, new Set());
    dependents.set(file.id, new Set());
  }

  const seen = new Set<string>();

  for (const file of being.files) {
    if (file.isBinary) continue;

    const loaded = store.load(file);
    if (!loaded) continue;

    const imports = extractImports(file, loaded.content);
    if (imports.length === 0) continue;
    filesParsed++;

    const externalList: string[] = [];

    for (const raw of imports) {
      const resolved = resolveOne(raw, file, index);

      if (resolved.external) {
        externalRefs++;
        externalList.push(raw.specifier);
        continue;
      }
      if (resolved.fileIds.length === 0) {
        unresolvedRelative++;
        continue;
      }

      for (const targetId of resolved.fileIds) {
        const edgeKey = `${file.id}→${targetId}`;
        if (seen.has(edgeKey)) continue;
        seen.add(edgeKey);

        edges.push({ from: file.id, to: targetId, specifier: raw.specifier });
        dependencies.get(file.id)!.add(targetId);
        dependents.get(targetId)!.add(file.id);
      }
    }

    if (externalList.length > 0) externals.set(file.id, externalList);
  }

  return {
    graph: { edges, dependencies, dependents, externals },
    stats: { filesParsed, edges: edges.length, externalRefs, unresolvedRelative },
  };
}
