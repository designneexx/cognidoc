import Parser from 'tree-sitter';

import { extractDecls, extractImportsOf, SPECS } from './extract';
import { grammarFor } from './grammars';
import type { SyntaxNode } from './node';
import type { ParsedFile, SyntaxErrorRange, SyntaxLanguage } from './types';

/**
 * SyntaxModel. Разбор файла и честный статус результата.
 *
 * Главное здесь — не разбор (его делает грамматика), а различение трёх
 * исходов: разобрано, разобрано частично и не разобрано. Прежний `extractImports`
 * возвращал `[]` и при отсутствии импортов, и при исключении, поэтому «нет
 * зависимостей» и «не смог прочитать» были одним и тем же. Ошибка разбора,
 * выданная за пустой результат, — это ложное знание о проекте.
 */

/** Больше мегабайта не разбираем: это сгенерированный или двоичный текст. */
const MAX_SOURCE_CHARS = 1_000_000;

/** Сколько участков ошибок хранить: остальные не меняют решения. */
const MAX_ERRORS = 200;

const BY_EXTENSION: Record<string, SyntaxLanguage> = {
  '.ts': 'typescript',
  '.mts': 'typescript',
  '.cts': 'typescript',
  '.tsx': 'tsx',
  '.js': 'javascript',
  '.jsx': 'javascript',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.py': 'python',
  '.pyi': 'python',
  '.go': 'go',
  '.java': 'java',
  '.cs': 'csharp',
  '.cpp': 'cpp',
  '.cc': 'cpp',
  '.cxx': 'cpp',
  '.hpp': 'cpp',
  '.hh': 'cpp',
  '.hxx': 'cpp',
  '.h': 'cpp',
  '.rs': 'rust',
  '.php': 'php',
  '.rb': 'ruby',
};

export function languageForExt(ext: string): SyntaxLanguage | undefined {
  return BY_EXTENSION[ext.toLowerCase()];
}

type ParserLike = {
  setLanguage(language: unknown): void;
  parse(input: string): { rootNode: SyntaxNode };
};

const parsers = new Map<SyntaxLanguage, ParserLike>();

function parserFor(language: SyntaxLanguage): ParserLike | undefined {
  const known = parsers.get(language);
  if (known) return known;

  const grammar = grammarFor(language);
  if (!grammar) return undefined;

  try {
    const parser = new Parser() as unknown as ParserLike;
    parser.setLanguage(grammar);
    parsers.set(language, parser);

    return parser;
  } catch {
    return undefined;
  }
}

/** Участки дерева, помеченные как ошибка или как недостающий узел. */
function errorSpans(root: SyntaxNode): { fromIndex: number; toIndex: number }[] {
  const spans: { fromIndex: number; toIndex: number }[] = [];

  const visit = (node: SyntaxNode): void => {
    if (spans.length >= MAX_ERRORS) return;
    if (node.isMissing || node.isError) {
      spans.push({ fromIndex: node.startIndex, toIndex: node.endIndex });
    }

    for (const child of node.namedChildren) visit(child);
  };

  visit(root);

  return spans;
}

/** Те же участки в номерах строк: их видит читатель отчёта. */
function errorRanges(root: SyntaxNode): SyntaxErrorRange[] {
  const ranges: SyntaxErrorRange[] = [];

  const visit = (node: SyntaxNode): void => {
    if (ranges.length >= MAX_ERRORS) return;
    if (node.isMissing || node.isError) {
      ranges.push({ fromLine: node.startPosition.row + 1, toLine: node.endPosition.row + 1 });
    }

    for (const child of node.namedChildren) visit(child);
  };

  visit(root);

  return ranges;
}

export function parseContent(params: {
  relPath: string;
  ext: string;
  content: string;
  /** Дополнительный анализ в пределах того же разбора, без удержания дерева. */
  inspect?: (root: SyntaxNode, file: ParsedFile, content: string) => void;
}): ParsedFile {
  const language = languageForExt(params.ext);
  const base = { relPath: params.relPath, ext: params.ext };

  if (!language) {
    return {
      ...base,
      status: 'unsupported',
      decls: [],
      imports: [],
      errors: [],
      reason: 'нет грамматики для расширения',
    };
  }

  if (params.content.length > MAX_SOURCE_CHARS) {
    return {
      ...base,
      language,
      status: 'unsupported',
      decls: [],
      imports: [],
      errors: [],
      reason: 'файл больше мегабайта',
    };
  }

  const parser = parserFor(language);
  if (!parser) {
    return {
      ...base,
      language,
      status: 'unsupported',
      decls: [],
      imports: [],
      errors: [],
      reason: 'грамматика не загрузилась',
    };
  }

  let root: SyntaxNode;

  try {
    root = parser.parse(params.content).rootNode;
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'разбор упал';

    return { ...base, language, status: 'failed', decls: [], imports: [], errors: [], reason };
  }

  const spec = SPECS[language];
  const spans = errorSpans(root);
  const decls = extractDecls({ root, content: params.content, spec, errors: spans });
  const imports = extractImportsOf({ root, spec });
  const errors = errorRanges(root);

  /**
   * Ошибка без единого объявления — это провал, а не пустой файл: иначе
   * «нет сущностей» и «не смог разобрать» выглядели бы одинаково.
   */
  if (errors.length > 0 && decls.length === 0 && imports.length === 0) {
    return {
      ...base,
      language,
      status: 'failed',
      decls,
      imports,
      errors,
      reason: 'дерево содержит только ошибки',
    };
  }

  const parsed: ParsedFile = {
    ...base,
    language,
    status: errors.length > 0 ? 'partial' : 'ok',
    decls,
    imports,
    errors,
  };
  params.inspect?.(root, parsed, params.content);
  return parsed;
}
