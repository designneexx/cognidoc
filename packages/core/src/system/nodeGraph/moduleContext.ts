import { posix as path } from 'node:path';
import type { AtomicNode, ExplicitRelation, NodeGraph } from '@cognidoc/contracts';
import type { SyntaxNode } from '../../syntax/node';
import type { ArchitectSketch } from '../../types';
import { readPackage } from '../graph/importGraph';
import { technicalCategoryOf } from '../graph/technical';
import type { RunContext } from '../orchestration/run/context';
import type { TreeFacts } from './adapters';

type Scope = {
  lines: string[];
  sources: string[];
  manifestLabel?: string;
  comment?: string;
  entry?: boolean;
  publicEntry?: boolean;
  architectureHint?: boolean;
};
type Manifest = { node: AtomicNode; label: string; entry?: string };

function brief(text: string, limit = 280): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > limit ? line.slice(0, limit - 1) + '…' : line;
}

/** Только строка первым оператором тела. Строки в присваиваниях и примерах не являются docstring. */
export function recordDocstring(node: SyntaxNode, facts: TreeFacts): void {
  if (node.type !== 'string' || node.parent?.type !== 'expression_statement') return;
  const body = node.parent.parent;
  if (!body || !['block', 'module'].includes(body.type)) return;
  let ownerLine = 0;
  if (body.type === 'block') {
    const owner = body.parent;
    if (!owner || !['class_definition', 'function_definition'].includes(owner.type)) return;
    ownerLine =
      (owner.parent?.type === 'decorated_definition' ? owner.parent : owner).startPosition.row + 1;
  }
  if (body.namedChildren.find((n) => n.type !== 'comment')?.startIndex !== node.startIndex) return;
  const match = /^(?:r|u)?("""|'''|"|')([\s\S]*)\1$/i.exec(node.text);
  if (!match) return;
  facts.commentSpans.push({ from: node.startIndex, to: node.endIndex });
  (facts.docstrings ??= []).push({
    ownerLine,
    fromLine: node.startPosition.row + 1,
    toLine: node.endPosition.row + 1,
    text: brief(match[2]),
  });
}

/** Ключ 0 оставлен для вступления файла, остальные — первые строки объявлений. */
function commentsOf(source: string, facts: TreeFacts): Map<number, string> {
  const result = new Map<number, string>();
  const lines = source.split('\n');
  const firstCode = facts.statements[0]?.from;
  const prelude = firstCode !== undefined ? source.slice(0, firstCode).split('\n').length : 1;
  let previousEnd = -1;
  for (const { fromLine, toLine } of facts.comments ?? []) {
    const text = lines.slice(fromLine - 1, Math.min(fromLine + 10, toLine)).join('\n');
    if (/^\s*#!/.test(text)) continue;
    let note = brief(
      text.replace(/^\s*(?:\/\*+|\/\/+|#+|\*(?!\/))\s?/gm, '').replace(/\*\/\s*$/, ''),
    );
    if (!note) continue;
    if (fromLine === previousEnd + 1 && result.has(fromLine) && /^\s*(?:\/\/|#)/.test(text))
      note = brief(result.get(fromLine) + ' ' + note);
    previousEnd = toLine;
    const row = lines[toLine]?.trim();
    if ((fromLine < prelude || fromLine === 1) && !row && !result.has(0)) result.set(0, note);
    if (row) result.set(toLine + 1, note);
  }
  for (const doc of facts.docstrings ?? []) if (doc.text) result.set(doc.ownerLine, doc.text);
  return result;
}

export const manifests: Record<string, string> = {
  javascript: 'package.json',
  typescript: 'package.json',
  tsx: 'package.json',
  python: 'pyproject.toml',
  rust: 'Cargo.toml',
  go: 'go.mod',
};

/** Читаем только имя и описание пакета. Зависимости, команды и значения конфигурации в запрос не попадают. */
function manifestOf(node: AtomicNode, source: string): Manifest | undefined {
  let name: string | undefined;
  let description: string | undefined;
  let entry: string | undefined;
  if (node.name === 'package.json') {
    const pkg = readPackage(source);
    if (!pkg) return;
    name = pkg.name;
    const metadata = JSON.parse(source);
    if (typeof metadata.description === 'string') description = metadata.description;
    // importGraph допускает types как ориентир. Для точки входа требуем
    // непосредственно объявленный путь и не приравниваем types к runtime.
    const route = metadata.exports;
    const root = typeof route === 'string' ? route : (route?.['.'] ?? route);
    const candidate =
      route === undefined
        ? (metadata.main ?? metadata.module)
        : typeof root === 'string'
          ? root
          : (root?.import ?? root?.require ?? root?.default);
    if (typeof candidate === 'string' && candidate.trim() && !candidate.includes('*'))
      entry = path.join(path.dirname(node.relPath), candidate);
  } else if (node.name === 'go.mod') {
    name = /^module\s+([\w./-]+)/m.exec(source)?.[1];
  } else {
    // Для TOML поддерживаем однострочные литералы в секции пакета.
    const section = node.name === 'Cargo.toml' ? '[package]' : '[project]';
    let active = false;
    for (const line of source.split('\n')) {
      if (line.trimStart().startsWith('[')) active = line.trim() === section;
      if (!active) continue;
      const field = /^\s*(name|description)\s*=\s*(["'])(.*?)\2\s*(?:#.*)?$/.exec(line);
      if (field?.[1] === 'name') name = field[3];
      if (field?.[1] === 'description') description = field[3];
    }
  }
  if (!name?.trim()) return;
  return { node, label: brief([name, description].filter(Boolean).join(' — ')), entry };
}

/** Черновик Архитектора основан только на дереве. Привязка по точному пути, без совпадения имён. */
function hintsByPath(sketch?: ArchitectSketch): Map<string, string> {
  const hints = new Map<string, string>();
  if (!sketch) return hints;
  const drafts = [
    ...sketch.capabilityDraft.map((item) => ({
      text: item.name + ' — ' + item.rationale,
      confidence: item.confidence,
    })),
    ...sketch.hypotheses.map((item) => ({ text: item.statement, confidence: item.confidence })),
  ].sort((a, b) => b.confidence - a.confidence);
  for (const { text } of drafts) {
    const hint = brief(text, 220);
    for (const word of hint.replaceAll('\\', '/').match(/[\p{L}\p{N}_.@/-]+/gu) ?? []) {
      const key = word.replace(/^\.\//, '').replace(/[./]+$/, '');
      if (key && !hints.has(key)) hints.set(key, hint);
    }
  }
  return hints;
}

export function moduleContext(
  run: Pick<RunContext, 'being' | 'store' | 'syntax'>,
  graph: NodeGraph,
  sketch?: ArchitectSketch,
): (node: AtomicNode) => Scope {
  const files = new Map(run.being.files.map((file) => [file.relPath, file]));
  const local = graph.nodes.filter((node) => !node.external && node.projectId === graph.projectId);
  const modules = new Map(
    local.filter((node) => node.kind === 'файл').map((node) => [node.id, node]),
  );
  const syntax = run.syntax as typeof run.syntax & { facts?: Map<string, TreeFacts> };
  const manifestsByPath = new Map<string, Manifest | undefined>();
  const comments = new Map<string, Map<number, string>>();
  const firstOnLine = new Map<string, string>();
  const exports = new Map<string, ExplicitRelation[]>();
  const imports = new Map<string, ExplicitRelation>();
  const unresolved = new Map<string, ExplicitRelation[]>();
  const hints = hintsByPath(sketch);
  for (const node of local) {
    if (node.kind === 'файл') continue;
    const key = node.relPath + ':' + node.fromLine;
    if (!firstOnLine.has(key)) firstOnLine.set(key, node.id);
  }
  for (const node of modules.values()) {
    const file = files.get(node.relPath);
    if (!file) continue;
    const facts = syntax.facts?.get(node.relPath);
    const manifest = Object.values(manifests).includes(node.name);
    if (!manifest && !facts?.comments?.length && !facts?.docstrings?.length) continue;
    const source = run.store.load(file);
    if (!source || source.truncated) continue;
    if (facts) comments.set(node.relPath, commentsOf(source.content, facts));
    if (manifest) manifestsByPath.set(node.relPath, manifestOf(node, source.content));
  }
  for (const edge of graph.explicit) {
    if (edge.kind === 'imports' && edge.form === 'static')
      imports.set(edge.from + ':' + edge.reference, edge);
    if (edge.status !== 'resolved' && edge.kind !== 'imports' && edge.kind !== 'exports') {
      if (!unresolved.has(edge.from)) unresolved.set(edge.from, []);
      unresolved.get(edge.from)!.push(edge);
    }
    if (
      edge.kind !== 'exports' ||
      edge.status !== 'resolved' ||
      !edge.to ||
      !modules.has(edge.from)
    )
      continue;
    if (!exports.has(edge.to)) exports.set(edge.to, []);
    exports.get(edge.to)!.push(edge);
  }

  function nearest(node: AtomicNode): Manifest | undefined {
    const name = manifests[node.language ?? ''];
    if (!name) return;
    let dir = path.dirname(node.relPath);
    for (;;) {
      const key = path.join(dir, name);
      if (manifestsByPath.has(key)) return manifestsByPath.get(key);
      if (dir === path.dirname(dir)) return;
      dir = path.dirname(dir);
    }
  }

  // Статического импорта модуля недостаточно. Нужна привязка именно к имени экспорта.
  const importsByName = new Map<string, { file: AtomicNode; alias: string }>();
  const importsByTarget = new Map<string, { file: AtomicNode; alias: string; imported: string }>();
  const uncertain = new Map<string, ExplicitRelation>();
  const shadowed = new Set<string>();
  const packages = new Map<string, Manifest>();
  for (const file of modules.values()) {
    const pkg = nearest(file);
    if (pkg) packages.set(file.relPath, pkg);
    if (file.test) continue;
    const facts = syntax.facts?.get(file.relPath);
    if (!facts?.bindings.length) continue;
    for (const binding of facts.bindings) {
      const edge = imports.get(file.id + ':' + binding.specifier);
      if (edge?.status === 'resolved' && edge.to) {
        const resolved = edge.bindings?.find(
          (item) =>
            item.local === binding.local &&
            item.imported === binding.imported &&
            item.status === 'resolved',
        );
        if (resolved?.to && !importsByTarget.has(resolved.to))
          importsByTarget.set(resolved.to, {
            file,
            alias: binding.local,
            imported: binding.imported,
          });
        const key = edge.to + ':' + binding.imported;
        if (!importsByName.has(key)) importsByName.set(key, { file, alias: binding.local });
      } else if (edge?.status === 'ambiguous' || edge?.status === 'unresolved') {
        uncertain.set(file.relPath + ':' + binding.local, edge);
      }
    }
    for (const ref of facts.refs) {
      if (ref.shadowed && uncertain.has(file.relPath + ':' + ref.reference))
        shadowed.add(file.relPath + ':' + ref.reference + ':' + ref.line);
    }
  }
  const memo = new Map<string, Scope>();
  return (node) => {
    if (node.external || node.projectId !== graph.projectId) return { lines: [], sources: [] };
    const cached = memo.get(node.id);
    if (cached) return cached;
    const lines: string[] = [];
    const sources = new Set<string>();
    let remaining = 1300;
    function add(line: string, ...ids: string[]) {
      if (lines.length >= 6 || line.length > 300 || line.length + 1 > remaining) return;
      lines.push(line);
      remaining -= line.length + 1;
      ids.forEach((id) => sources.add(id));
    }
    const { relPath, fromLine } = node;
    const classification = files.get(relPath)?.classification;
    const technical = technicalCategoryOf([relPath]);
    const category = technical ?? classification?.category;
    if (category)
      add(
        'Категория файла — ' +
          category +
          (!technical && classification?.source === 'inferred'
            ? ' (предположение классификатора)'
            : ''),
      );
    const notes = comments.get(relPath);
    const moduleNote = notes?.get(0);
    if (moduleNote) add(brief('Комментарий модуля — ' + moduleNote, 300));
    const manifest = packages.get(relPath);
    if (manifest) {
      add(
        brief('Пакет по ' + manifest.node.relPath + ' — ' + manifest.label, 300),
        manifest.node.id,
      );
    }
    // Неразрешённую цель разбираем только у узла, который ссылается на локальное
    // имя импорта. Одноимённый параметр не даёт даже такой привязки.
    const shown = new Set<string>();
    for (const ref of unresolved.get(node.id) ?? []) {
      const key = relPath + ':' + ref.reference;
      const edge = uncertain.get(key);
      if (!edge || shown.has(key) || shadowed.has(key + ':' + ref.line)) continue;
      shown.add(key);
      const candidates = (edge.candidates ?? []).flatMap((id) => modules.get(id) ?? []).slice(0, 2);
      const reason =
        'Цель импорта не подтверждена [' +
        edge.status +
        '] ' +
        ref.reference +
        ' (строка ' +
        ref.line +
        '), импорт из ' +
        brief(edge.reference, 90) +
        ' на строке ' +
        edge.line;
      const paths = candidates.map((file) => file.relPath).join(', ');
      if (paths && reason.length + paths.length < 280)
        add(reason + '. Кандидаты — ' + paths, edge.from, ...candidates.map((file) => file.id));
      else add(reason, edge.from);
      if (shown.size === 2) break;
    }
    const visible = (exports.get(node.id) ?? [])
      .map((edge) => {
        const file = modules.get(edge.from)!;
        const pkg = packages.get(file.relPath);
        const entry = pkg?.entry === file.relPath ? pkg : undefined;
        const importer = importsByName.get(edge.from + ':' + edge.reference);
        return { file, edge, entry, importer, priority: Number(!!entry) * 2 + Number(!!importer) };
      })
      .sort((a, b) => b.priority - a.priority);
    for (const { file, edge, entry, importer } of visible.slice(0, 2)) {
      const via = file.relPath + ':' + edge.line + ' — ' + edge.reference;
      if (entry)
        add(
          'Экспорт из точки входа пакета по ' + entry.node.relPath + ' — ' + via,
          file.id,
          entry.node.id,
        );
      else add('Экспорт модуля ' + via, file.id);
      if (importer)
        add(
          'Импорт имени ' +
            edge.reference +
            ' как ' +
            importer.alias +
            ' в ' +
            importer.file.relPath +
            '. Сам импорт не доказывает вызов.',
          file.id,
          importer.file.id,
        );
    }
    const dir = path.dirname(relPath);
    const reexport = importsByTarget.get(node.id);
    if (reexport && !visible.some((item) => item.importer))
      add(
        'Импорт имени ' +
          reexport.imported +
          ' как ' +
          reexport.alias +
          ' в ' +
          reexport.file.relPath +
          '. Сам импорт не доказывает вызов.',
        reexport.file.id,
      );
    const hint = hints.get(relPath) ?? (dir.includes('/') ? hints.get(dir) : undefined);
    if (hint) add('Гипотеза Архитектора по пути, требует проверки — ' + hint);
    const comment =
      firstOnLine.get(relPath + ':' + fromLine) === node.id ? notes?.get(fromLine) : undefined;
    const scope = {
      lines,
      sources: [...sources],
      manifestLabel: node.kind === 'файл' ? manifestsByPath.get(relPath)?.label : undefined,
      comment,
      entry: manifest?.entry === node.relPath,
      publicEntry: visible.some((item) => !!item.entry),
      architectureHint: !!hint,
    };
    memo.set(node.id, scope);
    return scope;
  };
}
