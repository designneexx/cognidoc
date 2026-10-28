import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'pathe';

/**
 * Корпус — это вывод core, прочитанный с диска как есть.
 *
 * Отдельного индекса нет намеренно: любой индекс пришлось бы перестраивать
 * после каждой генерации, а протухший индекс отвечает уверенно и неправильно.
 * Чтение шестидесяти markdown-файлов занимает миллисекунды, и этого достаточно.
 */

export const REPRESENTATION_DIR = 'philosophy-represenation';

export type CorpusPage = {
  /** Путь относительно корня представления: `details/packages/core/src/index_ts.md`. */
  readonly path: string;
  readonly title: string;
  /** Первый содержательный абзац: из него собирается оглавление для маршрутизатора. */
  readonly summary: string;
  readonly text: string;
};

const SUMMARY_LIMIT = 220;

/**
 * Страницы, исключённые из поиска.
 *
 * `index.md` — конкатенация всех детальных страниц разом, сотни килобайт.
 * Содержательно он не добавляет ничего: то же самое лежит в `details/`,
 * только адресуемое по файлам. В выдаче же он вытесняет всё остальное и
 * обрезается на середине, превращая точный ответ в обрывок. Для чтения
 * глазами он остаётся — фронт берёт страницы отдельно от поиска.
 */
const EXCLUDED = new Set(['index.md']);

async function collectMarkdown(dir: string, root: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });

  const nested = await Promise.all(
    entries.map(async (entry) => {
      const full = join(dir, entry.name);

      if (entry.isDirectory()) return collectMarkdown(full, root);

      return entry.name.endsWith('.md') ? [relative(root, full)] : [];
    }),
  );

  return nested.flat();
}

function titleOf(markdown: string, path: string): string {
  const heading = markdown.split('\n').find((line) => line.startsWith('# '));

  return heading ? heading.slice(2).trim() : path;
}

/** Первый абзац, который не заголовок, не ссылка и не служебная строка. */
function summaryOf(markdown: string): string {
  const line = markdown
    .split('\n')
    .map((item) => item.trim())
    .find((item) => item.length > 40 && !item.startsWith('#') && !item.startsWith('['));

  if (!line) return '';

  return line.length > SUMMARY_LIMIT ? `${line.slice(0, SUMMARY_LIMIT)}…` : line;
}

async function readPage(root: string, path: string): Promise<CorpusPage> {
  const text = await readFile(join(root, path), 'utf8');

  return { path, title: titleOf(text, path), summary: summaryOf(text), text };
}

/** Читает представление целиком. `projectDir` — корень проекта, не представления. */
export async function loadCorpus(projectDir: string): Promise<CorpusPage[]> {
  const root = join(projectDir, REPRESENTATION_DIR);
  const paths = await collectMarkdown(root, root);
  const wanted = paths.filter((path) => !EXCLUDED.has(path));
  const pages = await Promise.all(wanted.map((path) => readPage(root, path)));

  return pages.sort((left, right) => left.path.localeCompare(right.path));
}

/**
 * Оглавление для маршрутизатора: по строке на страницу.
 *
 * Это единственное, что модель видит на первом шаге. Саммари здесь важнее
 * пути: по `details/packages/core/src/claims_ts.md` нельзя понять, что файл
 * отвечает за проверяемость утверждений, а по первой строке страницы — можно.
 */
export function renderCatalog(pages: CorpusPage[]): string {
  return pages
    .map((page) => `- ${page.path} — ${page.title}${page.summary ? `. ${page.summary}` : ''}`)
    .join('\n');
}
