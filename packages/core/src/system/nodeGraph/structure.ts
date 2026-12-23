import { estimateCodeLines, type AtomicNode, type ExplicitRelation } from '@cognidoc/contracts';
import { createSyntaxIndex, type SyntaxIndex } from '../../syntax';
import type { ParsedFile, SyntaxDecl } from '../../syntax/types';
import { createFingerprint } from '../io/snapshots';
import type { RunContext } from '../orchestration/run/context';
import type { ProjectStructure } from '../orchestration/run/structure';
import { treeFacts, type TreeFacts } from './adapters';
import { settingsOf } from './adaptersSettings';
import { resolveReferences, type NodeModule } from './resolve';

export type NodeStructure = {
  nodes: AtomicNode[];
  explicit: ExplicitRelation[];
  usageLines: Map<ExplicitRelation, number[]>;
  forwards: Map<ExplicitRelation, ExplicitRelation[]>;
  /** Синтаксис импорта и реэкспорта остаётся в графе без самостоятельного запроса. */
  moduleSyntax: Set<string>;
  snippets: Map<string, string>;
};

type SourcePart = {
  body?: SyntaxDecl['body'];
  name: string;
  kind: string;
  declaration: string;
  from: number;
  to: number;
  fromLine: number;
  toLine: number;
  owner?: string;
  incomplete: boolean;
};

type NodeSyntaxIndex = SyntaxIndex & { facts: Map<string, TreeFacts> };

export function createNodeSyntaxIndex(
  restored?: Map<string, ParsedFile>,
  inspect?: Parameters<typeof createSyntaxIndex>[0],
): NodeSyntaxIndex {
  const facts = new Map<string, TreeFacts>();
  const index = createSyntaxIndex((root, file, content) => {
    facts.set(file.relPath, treeFacts(root, file, content));
    inspect?.(root, file, content);
  }, restored);
  return { ...index, facts };
}

function partOf(decl: SyntaxDecl, lines: number[]): SourcePart {
  const from = lines[decl.fromLine - 1]! + decl.fromColumn;
  return { ...decl, from, to: from + decl.snippet.length };
}

function lineOf(lines: number[], offset: number): number {
  let start = 0;
  let end = lines.length;
  while (start < end) {
    const mid = (start + end) >>> 1;
    if (lines[mid]! > offset) end = mid;
    else start = mid + 1;
  }
  return start;
}

/** При отсутствии AST делим по заголовкам и границам строк. Длинная строка тоже ограничена. */
function fragments(
  content: string,
  from: number,
  to: number,
  lines: number[],
  incomplete: boolean,
): SourcePart[] {
  const parts: SourcePart[] = [];
  const maxChars = 4_000;
  let line = lineOf(lines, from) - 1;
  while (from < to) {
    while (lines[line + 1] !== undefined && lines[line + 1]! <= from) line++;
    const first = line;
    let end = Math.min(from + maxChars, to);
    while (lines[line + 1] !== undefined && lines[line + 1]! < end) {
      const next = lines[line + 1]!;
      if (content[next] === '#' && /^#{1,6}\s/.test(content.slice(next, next + 8))) {
        end = next;
        break;
      }
      line++;
    }
    if (end < to && end === from + maxChars && lines[line]! > from) end = lines[line]!;
    const head = content.slice(from, end).trim().split('\n', 1)[0]?.trim().slice(0, 140);
    if (head) {
      parts.push({
        from,
        to: end,
        fromLine: first + 1,
        toLine: lines[line] === end ? line : line + 1,
        name: head.split(/[(:=]/, 1)[0]?.trim().slice(0, 80) || 'фрагмент',
        kind: 'фрагмент',
        declaration: head,
        incomplete,
      });
    }
    from = end;
  }
  return parts;
}

function sourceParts(parsed: ParsedFile, content: string, facts?: TreeFacts): SourcePart[] {
  const lines = [0];
  for (let i = 0; i < content.length; i++) if (content[i] === '\n') lines.push(i + 1);
  const declarations = [...parsed.decls, ...(facts?.extra ?? [])].map((decl) =>
    partOf(decl, lines),
  );
  const incomplete = parsed.status !== 'ok';
  if (!declarations.length) {
    const settings = settingsOf(parsed.ext, content);
    if (settings.length)
      return settings.map((setting) => ({
        ...setting,
        kind: 'настройка',
        incomplete: false,
        fromLine: lineOf(lines, setting.from),
        toLine: lineOf(lines, setting.to - 1),
      }));
    return fragments(content, 0, content.length, lines, incomplete);
  }

  // Вызовы регистрации, настройки и другие исполняемые части модуля за пределами объявлений.
  const result = [...declarations];
  for (const { from, to } of facts?.statements ?? []) {
    if (!declarations.some((decl) => decl.from >= from && decl.to <= to))
      result.push(...fragments(content, from, to, lines, incomplete));
  }
  return result.sort((a, b) => a.from - b.from || b.to - a.to);
}

/** Пробелы сохраняют позиции исходника, включая CRLF и суррогатные пары.
 * Один и тот же текст измеряется на уровне файла и его объявлений. */
function measuredSource(content: string, parts: SourcePart[], facts: TreeFacts): string {
  const ignored = [...facts.commentSpans];
  for (const { from, to, body } of parts) {
    if (!body) continue;
    if (from < body.from) ignored.push({ from, to: body.from });
    if (body.to < to) ignored.push({ from: body.to, to });
  }
  if (!ignored.length) return content;
  const pieces: string[] = [];
  let cursor = 0;
  for (const { from, to } of ignored.sort((a, b) => a.from - b.from)) {
    if (to <= cursor) continue;
    if (from > cursor) pieces.push(content.slice(cursor, from));
    pieces.push(content.slice(Math.max(from, cursor), to).replace(/[^\n]/g, ' '));
    cursor = to;
  }
  pieces.push(content.slice(cursor));
  return pieces.join('');
}

function addParts(
  module: NodeModule,
  parts: SourcePart[],
  content: string,
  result: NodeStructure,
): void {
  const { file, spans } = module;
  const measured = module.facts ? measuredSource(content, parts, module.facts) : content;
  const fallbackPath = module.facts ? undefined : file.relPath;
  file.codeLines = estimateCodeLines(measured, fallbackPath);
  const stack: typeof spans = [];
  const counts = new Map<string, number>();
  for (const part of parts) {
    while (stack.length && stack.at(-1)!.to < part.to) stack.pop();
    const parent = stack.at(-1)?.node ?? file;
    const { name, kind, owner, declaration, fromLine, toLine, incomplete } = part;
    // Номер строки и содержимое тела не входят в адрес. Счётчик различает одноимённые перегрузки.
    const key = JSON.stringify([parent.id, owner, kind, name]);
    const ordinal = counts.get(key) ?? 0;
    counts.set(key, ordinal + 1);
    const id = createFingerprint({ key, ordinal }, 'atom.v1').inputHash;
    const snippet = content.slice(part.from, part.to);
    const node: AtomicNode = {
      id,
      parentId: parent.id,
      projectId: file.projectId,
      relPath: file.relPath,
      name,
      kind,
      owner,
      language: file.language,
      declaration,
      fromLine,
      toLine,
      codeLines: estimateCodeLines(measured.slice(part.from, part.to), fallbackPath),
      hash: createFingerprint({ snippet }, 'atom.content.v1').inputHash,
      incomplete: incomplete || module.truncated,
    };
    const span = { node, from: part.from, to: part.to };
    stack.push(span);
    spans.push(span);
    result.nodes.push(node);
    if (
      !node.incomplete &&
      module.facts?.moduleSyntax.some((range) => range.from <= part.from && part.to <= range.to)
    )
      result.moduleSyntax.add(id);
    result.snippets.set(id, snippet);
    result.explicit.push({
      from: parent.id,
      to: id,
      kind: 'contains',
      status: 'resolved',
      reference: name,
      line: fromLine,
    });
  }
}

export function buildNodeStructure(
  run: Pick<RunContext, 'being' | 'store' | 'syntax'>,
  structure: Pick<ProjectStructure, 'graph'>,
  projectId: string,
): NodeStructure {
  const result: NodeStructure = {
    nodes: [],
    explicit: [],
    snippets: new Map(),
    usageLines: new Map(),
    forwards: new Map(),
    moduleSyntax: new Set(),
  };
  const modules = new Map<string, NodeModule>();
  const syntax: SyntaxIndex & Partial<NodeSyntaxIndex> = run.syntax;
  for (const source of run.being.files) {
    if (source.isBinary) continue;
    const loaded = run.store.load(source);
    const { relPath } = source;
    const parsed = loaded ? syntax.get(source, loaded.content) : undefined;
    const file: AtomicNode = {
      id: createFingerprint({ projectId, relPath }, 'module.v1').inputHash,
      projectId,
      relPath,
      name: source.name,
      kind: 'файл',
      language: parsed?.language,
      fromLine: 1,
      toLine: loaded?.lineCount || 1,
      declaration: relPath,
      incomplete: !loaded || loaded.truncated || parsed?.status !== 'ok',
      hash: loaded?.contentHash ?? '',
    };
    result.nodes.push(file);
    const facts = syntax.facts?.get(relPath);
    const module: NodeModule = { file, facts, spans: [], truncated: loaded?.truncated ?? true };
    modules.set(source.id, module);
    if (!loaded || !parsed) continue;
    result.snippets.set(file.id, loaded.content);
    const parts = sourceParts(parsed, loaded.content, facts);
    if (parts[0]?.kind === 'настройка') {
      file.language = source.ext.slice(1);
      file.incomplete = loaded.truncated;
    }
    addParts(module, parts, loaded.content, result);
  }
  resolveReferences(modules, structure.graph, result);
  return result;
}
