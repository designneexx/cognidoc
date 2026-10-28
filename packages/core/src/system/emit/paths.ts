/**
 * SystemModel. Отображение путей проекта в страницы представления.
 *
 * details повторяет структуру проекта настоящими каталогами. У каждого файла
 * своя страница, у каждого каталога — своя, лежащая рядом с ним:
 *
 *   packages/core/src/index.ts  →  details/packages/core/src/index_ts.md
 *   packages/core/src           →  details/packages/core/src.md
 *
 * Точки в имени файла становятся подчёркиваниями, поэтому страница файла
 * никогда не сталкивается со страницей каталога: каталог `src` даёт `src.md`,
 * а файл `src.md` дал бы `src_md.md`.
 */

export const REPRESENTATION_DIR = 'philosophy-represenation';
export const DETAILS_DIR = 'details';
export const MAIN_FILE = 'main.md';
/** Полный справочник: всё, что система знает о каждом файле, на одной странице. */
export const INDEX_FILE = 'index.md';

/** Символы, недопустимые в именах файлов Windows, плюс управляющие. */
function sanitizeSegment(segment: string): string {
  return segment.replace(/[<>:"/\\|?*]/g, '-').replace(/[\u0000-\u001f]/g, '').trim();
}

/** `package.json` → `package_json`, `.gitignore` → `_gitignore`. */
export function pageNameForFile(fileName: string): string {
  return sanitizeSegment(fileName).replace(/\./g, '_');
}

/** Страница файла: `packages/core/src/index.ts` → `details/packages/core/src/index_ts.md`. */
export function detailPageForFile(relPath: string): string {
  const segments = relPath.split('/');
  const fileName = segments.pop()!;
  const dirs = segments.map(sanitizeSegment);
  return [DETAILS_DIR, ...dirs, `${pageNameForFile(fileName)}.md`].join('/');
}

/** Страница каталога: `packages/core/src` → `details/packages/core/src.md`. */
export function detailPageForDirectory(relDir: string): string {
  const segments = relDir.split('/').filter(Boolean).map(sanitizeSegment);
  const last = segments.pop();
  if (!last) return `${DETAILS_DIR}/${MAIN_FILE}`;
  return [DETAILS_DIR, ...segments, `${last}.md`].join('/');
}

/**
 * Относительная ссылка от одной страницы к другой.
 *
 * Считается по каталогам самих страниц, а не путей проекта: страница каталога
 * лежит рядом с каталогом, а не внутри него, и наивный расчёт даёт лишний уровень.
 */
export function linkBetween(fromPage: string, toPage: string): string {
  const fromDirs = fromPage.split('/').slice(0, -1);
  const toSegments = toPage.split('/');

  let common = 0;
  while (
    common < fromDirs.length &&
    common < toSegments.length - 1 &&
    fromDirs[common] === toSegments[common]
  ) {
    common++;
  }

  const up = Array.from({ length: fromDirs.length - common }, () => '..');
  const down = toSegments.slice(common);
  const parts = [...up, ...down];

  return parts.length > 0 && parts[0] !== '..' ? `./${parts.join('/')}` : parts.join('/');
}

/** Все каталоги, встречающиеся в наборе путей, включая промежуточные. */
export function collectDirectories(relPaths: string[]): string[] {
  const dirs = new Set<string>();

  for (const relPath of relPaths) {
    const segments = relPath.split('/');
    segments.pop();
    for (let i = 1; i <= segments.length; i++) {
      dirs.add(segments.slice(0, i).join('/'));
    }
  }

  return [...dirs].filter(Boolean).sort();
}
