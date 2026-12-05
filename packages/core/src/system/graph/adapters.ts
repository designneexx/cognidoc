import type { SyntaxIndex } from '../../syntax/index';
import { languageForExt } from '../../syntax/parse';
import type { ParsedFile, ParseStatus, SyntaxImport } from '../../syntax/types';
import type { FileNode } from '../../types';

/**
 * SystemModel. Извлечение зависимостей из исходника.
 *
 * Это фактическая половина знания о проекте, и получена она должна быть
 * детерминированно. Спрашивать у модели «от чего зависит этот файл» —
 * значит получить правдоподобный список, в котором могут оказаться файлы,
 * которых нет: ровно так в прежнем прогоне возникли lerna.json
 * и src/utils/scanner.ts.
 *
 * Синтаксис импорта теперь берётся из дерева, а не из регулярных выражений:
 * закомментированный импорт, строка «import x from 'y'» и `require` внутри
 * строки больше не могут стать ребром графа по построению. Текстовые адаптеры
 * остались запасным путём для языков без грамматики — молча терять их
 * поддержку нельзя.
 */

export type ImportKind = 'relative' | 'internal' | 'external';

export type RawImport = {
  specifier: string;
  kind: ImportKind;
};

/**
 * Что получилось извлечь и в каком состоянии.
 *
 * Прежде ошибка разбора возвращала `[]`, и «импортов нет» было неотличимо
 * от «не смог прочитать». Теперь статус едет рядом со списком, и вызывающий
 * обязан его увидеть.
 */
export type ImportExtraction = {
  imports: RawImport[];
  status: ParseStatus;
  reason?: string;
};

export type LanguageAdapter = {
  name: string;
  extensions: string[];
  /** Насколько точно язык поддаётся такому разбору. Идёт в отчёт, не в логику. */
  fidelity: 'high' | 'medium' | 'low';
  extract(content: string): RawImport[];
};

// ─────────────────────────────────────────────────────────── подготовка ──

/**
 * Разбор исходника на код и строковые литералы.
 *
 * Комментарии выбрасываются: закомментированный импорт не должен стать ребром.
 * Строки остаются — в них лежат сами спецификаторы, — но их границы
 * запоминаются. Без этого `const s = "import x from './fake'"` выглядит
 * как настоящий импорт, потому что для регулярного выражения он им и является.
 */
type Scanned = { code: string; strings: [number, number][] };

function scanCLike(source: string): Scanned {
  let code = '';
  const strings: [number, number][] = [];

  let inLine = false;
  let inBlock = false;
  let quote: string | null = null;
  let stringStart = 0;

  for (let i = 0; i < source.length; i++) {
    const ch = source[i]!;
    const next = source[i + 1];

    if (inLine) {
      if (ch === '\n') {
        inLine = false;
        code += ch;
      }
      continue;
    }
    if (inBlock) {
      if (ch === '*' && next === '/') {
        inBlock = false;
        i++;
      }
      continue;
    }
    if (quote) {
      if (ch === '\\') {
        code += ch + (next ?? '');
        i++;
        continue;
      }
      code += ch;
      if (ch === quote) {
        strings.push([stringStart, code.length]);
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      stringStart = code.length;
      code += ch;
      continue;
    }
    if (ch === '/' && next === '/') {
      inLine = true;
      i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlock = true;
      i++;
      continue;
    }
    code += ch;
  }

  if (quote) strings.push([stringStart, code.length]);

  return { code, strings };
}

function insideString(strings: [number, number][], index: number): boolean {
  return strings.some(([from, to]) => index >= from && index < to);
}

function stripHashComments(source: string): string {
  return source
    .split('\n')
    .map((line) => {
      const index = line.indexOf('#');
      if (index === -1) return line;
      const before = line.slice(0, index);
      // Решётка внутри строки — не комментарий.
      const quotes = (before.match(/["']/g) ?? []).length;
      return quotes % 2 === 0 ? before : line;
    })
    .join('\n');
}

function classify(specifier: string): ImportKind {
  if (specifier.startsWith('.') || specifier.startsWith('/')) return 'relative';
  return 'external';
}

/**
 * Прогон набора шаблонов по исходнику.
 *
 * strings — границы строковых литералов. Совпадение, начавшееся внутри литерала,
 * отбрасывается: это текст про импорт, а не импорт.
 */
function collect(
  source: string,
  patterns: RegExp[],
  strings: [number, number][] = [],
): RawImport[] {
  const found = new Map<string, RawImport>();

  for (const pattern of patterns) {
    const flags = pattern.flags.includes('g') ? pattern.flags : pattern.flags + 'g';
    const regex = new RegExp(pattern.source, flags);

    let match: RegExpExecArray | null;
    while ((match = regex.exec(source)) !== null) {
      if (match[0].length === 0) regex.lastIndex++;

      const specifier = match[1]?.trim();
      if (!specifier) continue;
      if (insideString(strings, match.index)) continue;
      if (!found.has(specifier)) found.set(specifier, { specifier, kind: classify(specifier) });
    }
  }

  return [...found.values()];
}

// ──────────────────────────────────────────────────────────── адаптеры ──

const typescript: LanguageAdapter = {
  name: 'typescript/javascript',
  extensions: ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts'],
  fidelity: 'high',
  extract(content) {
    const { code, strings } = scanCLike(content);
    return collect(
      code,
      [
        /\bimport\s+[^;'"]*?\bfrom\s*['"]([^'"]+)['"]/,
        /\bimport\s*['"]([^'"]+)['"]/,
        /\bexport\s+[^;'"]*?\bfrom\s*['"]([^'"]+)['"]/,
        /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/,
        /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/,
      ],
      strings,
    );
  },
};

const python: LanguageAdapter = {
  name: 'python',
  extensions: ['.py', '.pyi'],
  fidelity: 'high',
  extract(content) {
    const source = stripHashComments(content);
    return collect(source, [/^\s*from\s+([.\w]+)\s+import\s+/m, /^\s*import\s+([.\w]+)/m]).map(
      (item) => ({
        specifier: item.specifier,
        // В питоне точка в начале — относительный импорт, а не расширение.
        kind: item.specifier.startsWith('.') ? ('relative' as const) : ('external' as const),
      }),
    );
  },
};

const go: LanguageAdapter = {
  name: 'go',
  extensions: ['.go'],
  fidelity: 'medium',
  extract(content) {
    const { code } = scanCLike(content);
    const imports: RawImport[] = [];

    // Блочная форма: import ( "a" \n "b" )
    const blocks = code.match(/\bimport\s*\(([\s\S]*?)\)/g) ?? [];
    for (const block of blocks) imports.push(...collect(block, [/['"]([^'"]+)['"]/]));

    imports.push(...collect(code, [/\bimport\s+(?:\w+\s+)?['"]([^'"]+)['"]/]));

    const unique = new Map(imports.map((item) => [item.specifier, item]));
    return [...unique.values()];
  },
};

const java: LanguageAdapter = {
  name: 'java/kotlin',
  extensions: ['.java', '.kt', '.kts', '.scala', '.groovy'],
  fidelity: 'medium',
  extract(content) {
    const { code, strings } = scanCLike(content);
    return collect(code, [/^\s*import\s+(?:static\s+)?([\w.]+)\s*;?/m], strings);
  },
};

const csharp: LanguageAdapter = {
  name: 'c#',
  extensions: ['.cs'],
  fidelity: 'low',
  extract(content) {
    // using — это пространство имён, а не файл. Рёбер отсюда почти не получить,
    // но состав используемых пространств всё равно говорит Инженеру о роли файла.
    const { code, strings } = scanCLike(content);
    return collect(code, [/^\s*(?:global\s+)?using\s+(?:static\s+)?([\w.]+)\s*;/m], strings);
  },
};

const rust: LanguageAdapter = {
  name: 'rust',
  extensions: ['.rs'],
  fidelity: 'medium',
  extract(content) {
    const { code, strings } = scanCLike(content);
    return [
      // `mod scanner;` объявляет соседний файл — это относительная ссылка.
      ...collect(code, [/^\s*(?:pub\s+)?mod\s+(\w+)\s*;/m], strings).map((item) => ({
        specifier: `./${item.specifier}`,
        kind: 'relative' as const,
      })),
      ...collect(code, [/^\s*(?:pub\s+)?use\s+([\w:]+)/m], strings),
    ];
  },
};

const php: LanguageAdapter = {
  name: 'php',
  extensions: ['.php'],
  fidelity: 'medium',
  extract(content) {
    const { code, strings } = scanCLike(content);
    return [
      ...collect(code, [/\b(?:require|include)(?:_once)?\s*\(?\s*['"]([^'"]+)['"]/], strings),
      ...collect(code, [/^\s*use\s+([\w\\]+)\s*;/m], strings),
    ];
  },
};

const ruby: LanguageAdapter = {
  name: 'ruby',
  extensions: ['.rb'],
  fidelity: 'medium',
  extract(content) {
    const source = stripHashComments(content);
    return collect(source, [/^\s*(?:require|require_relative)\s+['"]([^'"]+)['"]/m]).map(
      (item) => ({
        specifier: item.specifier,
        kind:
          item.specifier.includes('/') || item.specifier.startsWith('.')
            ? ('relative' as const)
            : ('external' as const),
      }),
    );
  },
};

const ADAPTERS: LanguageAdapter[] = [typescript, python, go, java, csharp, rust, php, ruby];

const BY_EXTENSION = new Map<string, LanguageAdapter>(
  ADAPTERS.flatMap((adapter) => adapter.extensions.map((ext) => [ext, adapter] as const)),
);

export function adapterFor(file: FileNode): LanguageAdapter | undefined {
  return BY_EXTENSION.get(file.ext);
}

/** Форма импорта → вид ссылки. Пути решает importGraph, здесь только признак. */
function kindOf(item: SyntaxImport): ImportKind {
  switch (item.form) {
    case 'mod':
      return 'relative';
    case 'using':
      // Пространство имён не адресует файл: это внешняя ссылка по определению.
      return 'external';
    case 'include':
      /**
       * `#include "core.hpp"` — заголовок проекта, `#include <vector>` —
       * системный. Прежде оба считались внешними, и локальная связь между
       * переводом и его заголовком терялась на резолвинге.
       */
      if (item.local === true) return 'internal';
      if (item.local === false) return 'external';

      return classify(item.specifier);
    case 'use':
    case 'dynamic':
    case 'static':
    case 'reexport':
    case 'require':
    default:
      return classify(item.specifier);
  }
}

function fromParsed(parsed: ParsedFile): ImportExtraction {
  const found = new Map<string, RawImport>();

  for (const item of parsed.imports) {
    const specifier = item.specifier.trim();
    if (!specifier) continue;

    const key = `${item.form}:${specifier}`;
    if (!found.has(key)) found.set(key, { specifier, kind: kindOf(item) });
  }

  return {
    imports: [...found.values()],
    status: parsed.status,
    ...(parsed.reason ? { reason: parsed.reason } : {}),
  };
}

function fromLegacy(file: FileNode, content: string): ImportExtraction {
  const adapter = adapterFor(file);
  if (!adapter) return { imports: [], status: 'unsupported', reason: 'нет адаптера' };

  try {
    return { imports: adapter.extract(content), status: 'ok' };
  } catch (error) {
    // Запасной путь тоже может сломаться — но теперь это видно, а не выглядит
    // как файл без зависимостей.
    return {
      imports: [],
      status: 'failed',
      reason: error instanceof Error ? error.message : 'адаптер упал',
    };
  }
}

/**
 * Импорты файла со статусом разбора.
 *
 * Дерево идёт первым: если для расширения есть грамматика, регулярные
 * выражения не участвуют вовсе. Это не оптимизация — регулярка на строке
 * `const doc = "import x from './fake'"` даёт ребро, которого нет в коде.
 *
 * Если индекс передан, его статус — окончательный. Прежде `unsupported`
 * молча уходил в регулярный запасной путь и возвращался как `ok`: «грамматика
 * не загрузилась» выглядело успешно разобранным файлом без импортов. Теперь
 * не разобранный файл говорит об этом сам, а запасной путь остаётся только
 * для языков, у которых грамматики нет вовсе.
 */
export function extractImportsDetailed(
  file: FileNode,
  content: string,
  index?: SyntaxIndex,
): ImportExtraction {
  if (!languageForExt(file.ext)) return fromLegacy(file, content);
  if (index) return fromParsed(index.get(file, content));

  return fromLegacy(file, content);
}

/** Совместимый контракт: тем, кому статус не нужен, список остаётся списком. */
export function extractImports(file: FileNode, content: string, index?: SyntaxIndex): RawImport[] {
  return extractImportsDetailed(file, content, index).imports;
}

export function knownExtensions(): string[] {
  return [...BY_EXTENSION.keys()];
}
