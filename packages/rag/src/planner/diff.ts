import { structuredPatch } from 'diff';

/**
 * Изменения файла в виде, пригодном для показа.
 *
 * Читателю не нужен весь файл: он просил поправить одну функцию, и показать
 * ей ради этого шестьсот строк — значит спрятать правку в шуме. Нужны только
 * изменённые участки с контекстом — так, как это делает ревью в merge request
 * или боковая панель diff в редакторе.
 *
 * Формат повторяет unified diff: строки с префиксом ` ` — контекст, `-` —
 * удалено, `+` — добавлено. Префикс не косметика: по нему фронт выбирает цвет
 * и подсветку, не разбирая diff самостоятельно.
 */

export type DiffLine = {
  /** ` ` — контекст, `-` — удалено, `+` — добавлено. */
  kind: 'context' | 'removed' | 'added';
  text: string;
  /** Номер строки в старом файле; у добавленных его нет. */
  oldLine?: number;
  /** Номер строки в новом файле; у удалённых его нет. */
  newLine?: number;
};

export type DiffHunk = {
  header: string;
  oldStart: number;
  newStart: number;
  lines: DiffLine[];
};

export type FileDiff = {
  path: string;
  /** Создаётся с нуля: старого содержимого нет. */
  added: boolean;
  /** Новый файл целиком: для создаваемых файлов diff бессмысленен. */
  content?: string;
  hunks: DiffHunk[];
  /** Сколько строк добавлено и удалено — для сводки в списке операций. */
  addedLines: number;
  removedLines: number;
  /** Язык подсветки: вычисляется по расширению, на фронте не угадывается. */
  language?: string;
};

/** Сколько контекста показывать вокруг правки: две строки — как в ревью. */
const CONTEXT = 2;

/**
 * Diff одного файла.
 *
 * `oldText` — текущее содержимое. Пустая строка означает новый файл: тогда
 * показывается он целиком, потому что сравнивать не с чем.
 */
export function diffOf(path: string, oldText: string, newText: string): FileDiff {
  if (oldText.length === 0) {
    return {
      path,
      added: true,
      content: newText,
      hunks: [],
      addedLines: newText.split('\n').length,
      removedLines: 0,
    };
  }

  if (oldText === newText) {
    return { path, added: false, hunks: [], addedLines: 0, removedLines: 0 };
  }

  const patch = structuredPatch(path, path, oldText, newText, '', '', { context: CONTEXT });

  let addedLines = 0;
  let removedLines = 0;
  const hunks: DiffHunk[] = [];

  for (const hunk of patch.hunks) {
    let oldLine = hunk.oldStart;
    let newLine = hunk.newStart;
    const lines: DiffLine[] = [];

    for (const raw of hunk.lines) {
      const marker = raw[0];
      const text = raw.slice(1);

      if (marker === '-') {
        removedLines++;
        lines.push({ kind: 'removed', text, oldLine });
        oldLine++;
        continue;
      }

      if (marker === '+') {
        addedLines++;
        lines.push({ kind: 'added', text, newLine });
        newLine++;
        continue;
      }

      lines.push({ kind: 'context', text, oldLine, newLine });
      oldLine++;
      newLine++;
    }

    hunks.push({
      header: `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`,
      oldStart: hunk.oldStart,
      newStart: hunk.newStart,
      lines,
    });
  }

  return { path, added: false, hunks, addedLines, removedLines };
}

/** Язык подсветки по расширению: без него код показывается серым текстом. */
export function languageOf(path: string): string {
  const ext = path.slice(path.lastIndexOf('.') + 1).toLowerCase();

  const known: Record<string, string> = {
    ts: 'tsx',
    tsx: 'tsx',
    js: 'jsx',
    jsx: 'jsx',
    mjs: 'jsx',
    cjs: 'jsx',
    json: 'json',
    css: 'css',
    html: 'markup',
    md: 'markdown',
    py: 'python',
    go: 'go',
    java: 'java',
    rs: 'rust',
    rb: 'ruby',
    php: 'php',
  };

  return known[ext] ?? 'tsx';
}
