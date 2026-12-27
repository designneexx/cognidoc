import { createHash } from 'node:crypto';
import { open, readdir, realpath, stat } from 'node:fs/promises';
import { basename, isAbsolute, relative, resolve, sep } from 'node:path';
import type { RawPage } from '../corpus/types';

const EXCLUDED = new Set([
  'node_modules',
  '.git',
  '.cognidoc',
  '.yalc',
  'dist',
  'build',
  'coverage',
  'philosophy-represenation',
]);
const PRIVATE = ['.env', '.npmrc', '.netrc', 'credentials', 'id_rsa', 'id_ed25519'];
const MAX_BYTES = 400_000;
export const SOURCE_PENDING_PURPOSE =
  'Исходник прочитан. Поведение следует из приведённого кода; подробный анализ ещё не выполнялся.';

/** Нормализует модельный путь, не разрешая выход за корень или служебные файлы. */
export function researchPath(input: string): string {
  const path = input.replaceAll('\\', '/').replace(/^\.\//, '');
  const parts = path.split('/');
  if (
    !path ||
    isAbsolute(path) ||
    path.includes(':') ||
    parts.some(
      (part) =>
        !part ||
        part === '.' ||
        part === '..' ||
        EXCLUDED.has(part) ||
        PRIVATE.some((name) => part.startsWith(name)),
    )
  ) {
    throw new Error(`Путь недоступен для исследования: ${input}`);
  }
  return path;
}

async function safePath(root: string, path: string): Promise<string> {
  const base = await realpath(root);
  const actual = await realpath(resolve(base, path));
  const rel = relative(base, actual);
  if (isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`)) {
    throw new Error(`Ссылка ведёт за пределы проекта: ${path}`);
  }
  if (rel) researchPath(rel);
  return actual;
}

export type ReadFile = {
  path: string;
  text: string;
  fingerprint: string;
  createdAt?: string;
  modifiedAt?: string;
  readAt?: string;
  changedDuring?: boolean;
};

export class SnapshotChangedError extends Error {
  constructor(path: string) {
    super(`Исходник или контекст ${path} изменился во время исследования; повторите вопрос`);
  }
}

/** Читает только выбранный файл; содержимое и хэш относятся к одному снимку. */
export async function readResearchFile(
  root: string,
  path: string,
  signal: AbortSignal,
): Promise<ReadFile> {
  signal.throwIfAborted();
  path = researchPath(path);
  for (let attempt = 0; attempt < 2; attempt++) {
    signal.throwIfAborted();
    const actual = await safePath(root, path);
    const before = await stat(actual, { bigint: true });
    if (!before.isFile() || before.size > MAX_BYTES)
      throw new Error(`Файл недоступен или слишком велик: ${path}`);
    const handle = await open(actual, 'r');
    try {
      const text = await handle.readFile({ encoding: 'utf8', signal });
      const after = await handle.stat({ bigint: true });
      const latest = await stat(await safePath(root, path), { bigint: true });
      signal.throwIfAborted();
      // Редактор может заменить файл переименованием. Сверяем открытый дескриптор и путь.
      if (
        [before, latest].some(
          (item) =>
            item.dev !== after.dev ||
            item.ino !== after.ino ||
            item.size !== after.size ||
            item.mtimeNs !== after.mtimeNs ||
            item.ctimeNs !== after.ctimeNs,
        )
      )
        continue;
      if (text.includes('\0') || Buffer.byteLength(text) > MAX_BYTES)
        throw new Error(`Двоичный или слишком большой файл: ${path}`);
      return {
        path,
        text,
        fingerprint: createHash('sha256').update(text).digest('hex'),
        ...(after.birthtimeMs > 0 ? { createdAt: after.birthtime.toISOString() } : {}),
        modifiedAt: after.mtime.toISOString(),
        readAt: new Date().toISOString(),
        ...(attempt > 0 ? { changedDuring: true } : {}),
      };
    } finally {
      await handle.close();
    }
  }
  throw new SnapshotChangedError(path);
}

/** Один уровень каталога: дерево раскрывается по мере необходимости. */
export async function listResearchDirectory(
  root: string,
  directory: string,
  signal: AbortSignal,
): Promise<string[]> {
  signal.throwIfAborted();
  const dir = directory === '.' ? '.' : researchPath(directory);
  const actual = await safePath(root, dir);
  const entries = await readdir(actual, { withFileTypes: true });
  return entries
    .flatMap((entry) => {
      const path = dir === '.' ? entry.name : `${dir}/${entry.name}`;
      try {
        researchPath(path);
      } catch {
        return [];
      }
      if (entry.isSymbolicLink()) return [];
      return [`${path}${entry.isDirectory() ? '/' : ''}`];
    })
    .sort()
    .slice(0, 500);
}

/** Первый содержательный абзац README целиком, включая переносы строк внутри него. */
function readmePurpose(text: string): string {
  const body = text
    .replace(/^\uFEFF/, '')
    .replace(/^---\r?\n[\s\S]*?\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/, '')
    .replace(/^[^\r\n]+\r?\n[=-]{3,}[ \t]*$/gm, '')
    .replace(/<!--[\s\S]*?-->/g, '');
  const paragraph: string[] = [];
  let fence = '';
  for (const line of body.split(/\r?\n/)) {
    const trimmed = line.trim();
    const marker = trimmed.match(/^(`{3,}|~{3,})/)?.[1];
    if (marker) {
      if (paragraph.length) break;
      if (!fence) fence = marker;
      else if (marker[0] === fence[0] && marker.length >= fence.length) fence = '';
      continue;
    }
    if (fence) continue;
    const decoration = /^#{1,6}(?:\s|$)|^\[?!\[|^[-=]{3,}$/.test(trimmed);
    if (!trimmed || decoration) {
      if (paragraph.length) break;
      continue;
    }
    paragraph.push(trimmed);
  }
  return paragraph.join(' ') || 'README проекта';
}

/** Прямые факты из исходника. Семантика кода здесь не выдумывается. */
export function sourcePage(file: ReadFile): RawPage {
  let purpose = SOURCE_PENDING_PURPOSE;
  let title = basename(file.path);
  if (title === 'package.json') {
    try {
      const pkg = JSON.parse(file.text) as Record<string, unknown>;
      if (typeof pkg.name === 'string') title = pkg.name;
      purpose =
        typeof pkg.description === 'string'
          ? pkg.description
          : 'Манифест пакета: имя, зависимости и команды указаны в исходнике.';
    } catch {
      /* Некорректный JSON остаётся исходником, а не проверенным манифестом. */
    }
  } else if (title.toLowerCase().startsWith('readme')) {
    purpose = readmePurpose(file.text);
  }
  return { relPath: file.path, title, purpose, nodes: [], claims: [] };
}
