import type { SyntaxDecl } from './types';

/**
 * SyntaxModel. Обход дерева и перевод смещений в строки.
 *
 * Нативное связывание Tree-sitter для Node отдаёт `startIndex`/`endIndex`
 * в единицах UTF-16 — тех же, в которых адресуется строка JavaScript.
 * Это не то же самое, что байтовые смещения WASM-сборки, поэтому проверять
 * их надо на данных, а не верить описанию: тесты `syntax/positions` держат
 * кириллицу, эмодзи и CRLF, и на них видна каждая ошибка перевода.
 *
 * Поэтому строки и колонки считаются арифметикой по самой строке, без
 * `Buffer.byteLength`: байтовый пересчёт на суррогатных парах разъезжается
 * ровно там, где текст перестаёт быть ASCII.
 */

/** Минимальная форма узла: так связывание типизируется без `any`. */
export type SyntaxNode = {
  type: string;
  startIndex: number;
  endIndex: number;
  startPosition: { row: number; column: number };
  endPosition: { row: number; column: number };
  text: string;
  namedChildren: SyntaxNode[];
  parent: SyntaxNode | null;
  hasError: boolean;
  /** Узел целиком является синтаксической ошибкой. */
  isError: boolean;
  isMissing: boolean;
  childForFieldName(name: string): SyntaxNode | null;
  child(index: number): SyntaxNode | null;
  namedChildCount: number;
};

/** Имя узла по полю, а если поля нет — по первому дочернему нужного типа. */
export function nameOf(node: SyntaxNode, field?: string, types: string[] = []): string {
  const byField = field ? node.childForFieldName(field) : null;
  if (byField && byField.text.trim().length > 0) return byField.text.trim();

  for (const type of types) {
    const found = node.namedChildren.find((child) => child.type === type);
    if (found && found.text.trim().length > 0) return found.text.trim();
  }

  return '';
}

/** Строка (1-based) по смещению в символах UTF-16. */
export function lineAt(content: string, index: number): number {
  let line = 1;
  const limit = Math.min(index, content.length);

  for (let position = 0; position < limit; position++) {
    if (content.charCodeAt(position) === 10) line += 1;
  }

  return line;
}

/** Колонка (0-based, в символах UTF-16) по смещению. */
export function columnAt(content: string, index: number): number {
  const limit = Math.min(index, content.length);
  const start = content.lastIndexOf('\n', Math.max(0, limit - 1));

  return start === -1 ? limit : limit - start - 1;
}

/**
 * Первая строка объявления без тела.
 *
 * Для карточки нужна сигнатура, а не весь участок: `export function run(a: A)`
 * без скобок тела. Обрезка идёт по оригиналу, поэтому форматирование остаётся
 * таким, каким его написал автор.
 */
export function declarationOf(snippet: string, name: string): string {
  const firstLine = snippet.split('\n')[0]?.trim() ?? '';
  const atName = firstLine.indexOf(name);
  const head = atName > 0 ? firstLine.slice(Math.max(0, atName - 40)) : firstLine;

  return head.replace(/\s*[{;]\s*$/, '').slice(0, 200);
}

/** Объявление из узла: диапазон, сниппет и сигнатура берутся из оригинала. */
export function declOf(
  node: SyntaxNode,
  content: string,
  params: {
    name: string;
    kind: SyntaxDecl['kind'];
    owner?: string;
    nested: boolean;
    incomplete: boolean;
  },
): SyntaxDecl {
  const from = node.startIndex;
  const to = node.endIndex;
  const snippet = content.slice(from, to);

  return {
    name: params.name,
    kind: params.kind,
    ...(params.owner ? { owner: params.owner } : {}),
    fromLine: lineAt(content, from),
    toLine: lineAt(content, Math.max(from, to - 1)),
    snippet,
    declaration: declarationOf(snippet, params.name),
    nested: params.nested,
    incomplete: params.incomplete,
    fromColumn: columnAt(content, from),
    toColumn: columnAt(content, Math.max(from, to - 1)),
  };
}

/** Обход в глубину по именованным детям: порядок — порядок исходника. */
export function walk(node: SyntaxNode, visit: (node: SyntaxNode) => void): void {
  visit(node);

  for (const child of node.namedChildren) walk(child, visit);
}
