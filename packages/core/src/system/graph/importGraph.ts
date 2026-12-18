import type { SyntaxIndex } from '../../syntax/index';
import type {
  Being,
  DependencyEdge,
  DependencyGraph,
  ExtractionFidelity,
  FileNode,
} from '../../types';
import type { SyncFileReader } from '../being/fileStore';
import { extractImportsDetailed, type RawImport } from './adapters';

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
  // C++: заголовок и реализация — разные расширения одного модуля.
  '.cc',
  '.cxx',
  '.cpp',
  '.h',
  '.hh',
  '.hpp',
  '.hxx',
  '.json',
  '.vue',
  '.svelte',
];

const INDEX_NAMES = ['index', 'mod', '__init__', 'main'];

/** Корни, от которых часто пишут «абсолютные» внутренние импорты. */
const SOURCE_ROOTS = ['', 'src/', 'lib/', 'app/', 'source/', 'internal/', 'pkg/', 'include/'];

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

// ───────────────────────────────────────────────── пакеты монорепо ──

/**
 * Пакеты внутри проекта.
 *
 * Монорепо — обычное дело, и до этой карты его части не были связаны вовсе:
 * `import { x } from '@cognidoc/apply'` не относительный, от корня не
 * разрешается, и уходил во внешние зависимости. На реальном проекте это
 * означало НОЛЬ межпакетных рёбер из двух тысяч связей: документация
 * описывала пять пакетов как пять несвязанных программ.
 *
 * Имя пакета берётся из его же манифеста, а не из `workspaces` корня: так
 * работает и npm, и pnpm, и lerna, и nx — схема не зависит от инструмента.
 * Манифест, у которого нет `name`, пакетом не считается (это, например,
 * `package.json` рядом с набором конфигов).
 */
type PackageInfo = {
  /** Каталог пакета от корня проекта. У корневого пакета — пустая строка. */
  dir: string;
  /** Точка входа, если манифест её объявляет. */
  entry: string;
};

type PackageMap = Map<string, PackageInfo>;

function entryOf(manifest: Record<string, unknown>): string {
  const direct = [manifest.main, manifest.module, manifest.types, manifest.typings];
  for (const value of direct) {
    if (typeof value === 'string') return value.replace(/^\.\//, '');
  }

  const exportsField = manifest.exports;

  if (typeof exportsField === 'string') return exportsField.replace(/^\.\//, '');

  if (exportsField && typeof exportsField === 'object') {
    const root = (exportsField as Record<string, unknown>)['.'];
    if (typeof root === 'string') return root.replace(/^\.\//, '');

    if (root && typeof root === 'object') {
      const record = root as Record<string, unknown>;
      for (const key of ['types', 'import', 'require', 'default']) {
        const value = record[key];
        if (typeof value === 'string') return value.replace(/^\.\//, '');
      }
    }
  }

  return '';
}

export function readPackage(content: string): { name: string; info: PackageInfo } | undefined {
  let parsed: unknown;

  try {
    parsed = JSON.parse(content);
  } catch {
    return undefined;
  }

  if (!parsed || typeof parsed !== 'object') return undefined;

  const manifest = parsed as Record<string, unknown>;
  const name = manifest.name;

  if (typeof name !== 'string' || !name.trim()) return undefined;

  return { name: name.trim(), info: { dir: '', entry: entryOf(manifest) } };
}

function buildPackageMap(being: Being, store: SyncFileReader): PackageMap {
  const packages: PackageMap = new Map();

  for (const file of being.files) {
    if (file.name !== 'package.json') continue;

    const loaded = store.load(file);
    if (!loaded) continue;

    const read = readPackage(loaded.content);
    if (!read) continue;

    packages.set(read.name, { ...read.info, dir: dirnameOf(file.relPath) });
  }

  return packages;
}

/** Имя пакета и остаток спецификатора: `@scope/pkg/deep/x` → `@scope/pkg` + `deep/x`. */
function splitPackage(
  specifier: string,
  packages: PackageMap,
): { info: PackageInfo; rest: string } | undefined {
  const exact = packages.get(specifier);
  if (exact) return { info: exact, rest: '' };

  for (const [name, info] of packages) {
    if (!specifier.startsWith(`${name}/`)) continue;

    return { info, rest: specifier.slice(name.length + 1) };
  }

  return undefined;
}

/**
 * Что имеется в виду под импортом пакета.
 *
 * Сначала объявленная точка входа, затем каталог с индексом в корне пакета,
 * затем `src/`. Последнее — не догадка: так устроено большинство монорепо,
 * где исходники лежат в подкаталоге, а `main` указывает на собранный файл,
 * которого на диске ещё нет.
 */
function packageTargets(info: PackageInfo, rest: string): string[] {
  const base = rest ? `${info.dir}/${rest}` : info.dir;

  if (rest) return candidatesFor(normalize(base));

  const roots = [base, `${base}/src`].filter((item) => item !== undefined);

  return [
    ...(info.entry ? candidatesFor(normalize(`${info.dir}/${info.entry}`)) : []),
    ...roots.flatMap((root) => candidatesFor(normalize(root))),
  ];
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
  packages: PackageMap,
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

  /**
   * 2. Пакет монорепо.
   *
   * Проверяется до эвристик по пути: `@cognidoc/apply` — не «внешняя
   * зависимость», это соседний каталог с собственным манифестом. Без этого
   * шага части одного проекта выглядели как отдельные программы, и по карте
   * связей от одной части нельзя было дойти до другой.
   */
  const pkg = splitPackage(raw.specifier, packages);
  if (pkg) {
    for (const candidate of packageTargets(pkg.info, pkg.rest)) {
      const hit = index.byPath.get(candidate);
      if (hit && hit.id !== from.id) return { fileIds: [hit.id], external: false };
    }

    // Свой же пакет, но файл не нашёлся: это не внешняя зависимость —
    // ошибка в манифесте или в сборке, а не чужой модуль.
    return { fileIds: [], external: false };
  }

  // 3. Не относительный и не пакет: возможно, это внутренний путь от корня исходников.
  //    Сначала спецификатор пробуется как файл — вместе с точкой в расширении.
  //    `core.hpp` из `#include "core.hpp"` — имя файла, а не `core/hpp`; прежде
  //    точка в расширении превращалась в разделитель, и локальный заголовок
  //    не находился ни по одному корню.
  const literal = raw.specifier.replace(/\\/g, '/').replace(/^\/+/, '');

  for (const root of SOURCE_ROOTS) {
    for (const candidate of candidatesFor(normalize(root + literal))) {
      const hit = index.byPath.get(candidate);
      if (hit && hit.id !== from.id) return { fileIds: [hit.id], external: false };
    }
  }

  // 3b. Точечная запись: `com.acme.Engine` — это путь, а не имя файла.
  //     Точки и обратные слэши приводим к слэшам — так java/c#/python
  //     попадают в ту же схему, что и остальные.
  const asPath = raw.specifier.replace(/[.\\]/g, '/').replace(/^\/+/, '');

  for (const root of SOURCE_ROOTS) {
    for (const candidate of candidatesFor(normalize(root + asPath))) {
      const hit = index.byPath.get(candidate);
      if (hit && hit.id !== from.id) return { fileIds: [hit.id], external: false };
    }
  }

  // 4. Хвостовое совпадение: Go импортирует пакет вместе с доменом модуля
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

  /**
   * Внутренняя цель, которой нет в проекте, — не внешняя зависимость.
   *
   * `#include "missing.hpp"` — это сломанная связь внутри проекта, а не
   * системная библиотека; статус unresolved говорит об этом прямо.
   */
  if (raw.kind === 'internal') return { fileIds: [], external: false };

  return { fileIds: [], external: true };
}

export type GraphBuildResult = {
  graph: DependencyGraph;
  stats: {
    filesParsed: number;
    edges: number;
    externalRefs: number;
    unresolvedRelative: number;
    /** Сколько рёбер прошло через манифест пакета, а не через путь файла. */
    packageEdges: number;
    /** Файлы, где синтаксис прочитан частично: объявления есть, но не все. */
    parsePartial: number;
    /** Файлы, которые не удалось разобрать: их зависимости неизвестны. */
    parseFailed: number;
    /** Файлы, разбор которых не поддержан: грамматика не загрузилась или файл велик. */
    parseUnsupported: number;
  };
};

/**
 * Точность извлечения зависимостей по расширению файла.
 *
 * high: надёжный статический анализ (TypeScript, compiled languages)
 * medium: парсер есть, но есть динамика (JavaScript, Python)
 * low: эвристика без парсера (CSS, Markdown, unknown)
 */
function fidelityFor(ext: string): ExtractionFidelity {
  switch (ext.toLowerCase()) {
    // High fidelity: статический анализ надёжен. C# и C++ перешли сюда после
    // миграции на дерево: синтаксис импорта теперь читается, а не угадывается.
    case '.ts':
    case '.tsx':
    case '.mts':
    case '.cts':
    case '.go':
    case '.rs':
    case '.java':
    case '.kt':
    case '.cs':
    case '.cpp':
    case '.cc':
    case '.cxx':
    case '.hpp':
    case '.hh':
    case '.hxx':
    case '.h':
    case '.swift':
    case '.scala':
      return 'high';

    // Medium fidelity: парсер есть, но динамические импорты возможны
    case '.js':
    case '.jsx':
    case '.mjs':
    case '.cjs':
    case '.py':
    case '.rb':
    case '.php':
      return 'medium';

    // Low fidelity: эвристика или не поддерживается
    case '.css':
    case '.scss':
    case '.sass':
    case '.less':
    case '.md':
    case '.html':
    case '.vue':
    case '.svelte':
    default:
      return 'low';
  }
}

export function buildDependencyGraph(
  being: Being,
  store: SyncFileReader,
  syntax?: SyntaxIndex,
): GraphBuildResult {
  const index = buildIndex(being.files);
  const packages = buildPackageMap(being, store);

  const edges: DependencyEdge[] = [];
  const dependencies = new Map<string, Set<string>>();
  const dependents = new Map<string, Set<string>>();
  const externals = new Map<string, string[]>();
  const quality = new Map<string, { fidelity: ExtractionFidelity; extractedCount: number }>();

  let filesParsed = 0;
  let externalRefs = 0;
  let unresolvedRelative = 0;
  let packageEdges = 0;
  let parsePartial = 0;
  let parseFailed = 0;
  let parseUnsupported = 0;

  for (const file of being.files) {
    dependencies.set(file.id, new Set());
    dependents.set(file.id, new Set());
  }

  const seen = new Set<string>();

  for (const file of being.files) {
    if (file.isBinary) continue;

    const loaded = store.load(file);
    if (!loaded) continue;

    /**
     * Разбор со статусом: файл, который не удалось прочитать, попадает в
     * отчёт, а не в «нет зависимостей». Это разные утверждения о проекте,
     * и путать их нельзя.
     */
    const extracted = extractImportsDetailed(file, loaded.content, syntax);

    if (extracted.status === 'partial') parsePartial++;
    if (extracted.status === 'failed') parseFailed++;
    if (extracted.status === 'unsupported') parseUnsupported++;
    if (extracted.status === 'failed') continue;

    const imports = extracted.imports;
    if (imports.length === 0) continue;
    filesParsed++;

    const fidelity = fidelityFor(file.ext);
    const externalList: string[] = [];
    let extractedCount = 0;

    for (const raw of imports) {
      extractedCount++;
      const resolved = resolveOne(raw, file, index, packages);

      if (resolved.external) {
        externalRefs++;
        externalList.push(raw.specifier);
        edges.push({
          from: file.id,
          to: '__external__',
          specifier: raw.specifier,
          status: 'external',
        });
        continue;
      }

      if (resolved.fileIds.length === 0) {
        unresolvedRelative++;
        edges.push({
          from: file.id,
          to: '__unresolved__',
          specifier: raw.specifier,
          status: 'unresolved',
          reason: 'путь не найден',
        });
        continue;
      }

      if (resolved.fileIds.length > 1) {
        // Несколько кандидатов — неоднозначность
        edges.push({
          from: file.id,
          to: resolved.fileIds[0]!, // берём первый, но маркируем
          specifier: raw.specifier,
          status: 'ambiguous',
          reason: `${resolved.fileIds.length} кандидатов`,
        });
        continue;
      }

      for (const targetId of resolved.fileIds) {
        const edgeKey = `${file.id}→${targetId}`;
        if (seen.has(edgeKey)) continue;
        seen.add(edgeKey);

        edges.push({
          from: file.id,
          to: targetId,
          specifier: raw.specifier,
          status: 'resolved',
        });
        dependencies.get(file.id)!.add(targetId);
        dependents.get(targetId)!.add(file.id);
        if (splitPackage(raw.specifier, packages)) packageEdges++;
      }
    }

    if (externalList.length > 0) externals.set(file.id, externalList);
    quality.set(file.id, { fidelity, extractedCount });
  }

  return {
    graph: { edges, dependencies, dependents, externals, quality },
    stats: {
      filesParsed,
      edges: edges.length,
      externalRefs,
      unresolvedRelative,
      packageEdges,
      parsePartial,
      parseFailed,
      parseUnsupported,
    },
  };
}
