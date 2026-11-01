import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'pathe';

/**
 * Корпус — это опубликованная документация, прочитанная из одного файла.
 *
 * Прежде он собирался из дерева markdown-страниц, и у этого было следствие,
 * заметное по ответам: в выдачу попадал `index.md` — конкатенация всего
 * разом, — вытеснял остальное и обрезался на середине. Файла больше нет, и
 * исключать его больше не нужно: каждая часть системы существует ровно в
 * одном экземпляре.
 *
 * Непроверенные утверждения сюда не попадают по построению: их нет в
 * источнике. Вики физически не может процитировать то, что не прошло проверку.
 */

export const REPRESENTATION_DIR = 'philosophy-represenation';
const DOCUMENTATION_FILE = 'documentation.json';

type Neighbour = { relPath: string; purpose: string };

type RawPage = {
  relPath: string;
  name: string;
  groups: string[];
  kind: string;
  layer: number;
  purpose: string;
  responsibilities: string[];
  entities: string[];
  placement?: string;
  dependsOn: Neighbour[];
  usedBy: Neighbour[];
  externals: string[];
  claims: {
    statement: string;
    evidence: { relPath: string; fromLine: number; toLine: number }[];
  }[];
  connections: { question: string; answer: string }[];
  nodes: { name: string; kind: string; description: string; fromLine: number; toLine: number }[];
};

type RawCategory = {
  name: string;
  rationale: string;
  parent?: string;
  children: string[];
  summary: string;
  keyPoints: string[];
  parts: string[];
  coveredParts: string[];
};

type RawDocumentation = {
  project: string;
  purpose: string;
  overview: string;
  categories: RawCategory[];
  pages: Record<string, RawPage>;
};

export type CorpusPage = {
  /** Путь исходника: он же идентификатор части и адрес страницы во фронте. */
  readonly path: string;
  readonly title: string;
  /** Строка для оглавления маршрутизатора. */
  readonly summary: string;
  /** Полный текст части для контекста ответчика. */
  readonly text: string;
  readonly raw?: string;
};

const OVERVIEW_PATH = 'Обзор проекта';

function list(title: string, items: string[]): string {
  return items.length > 0 ? `${title}:\n${items.map((item) => `- ${item}`).join('\n')}\n` : '';
}

/** Часть системы в виде текста: то же, что видит человек на странице. */
function renderPage(page: RawPage): string {
  return [
    `# ${page.relPath}`,
    page.groups.length > 0
      ? `Категории: ${page.groups.join(', ')}. Роль: ${page.kind}. Слой: ${page.layer}.`
      : `Роль: ${page.kind}. Слой: ${page.layer}.`,
    `Назначение: ${page.purpose}`,
    list('Что делает', page.responsibilities),
    list(
      'Из чего состоит',
      (page.nodes ?? []).map(
        (node) =>
          `${node.name} (${node.kind}, строки ${node.fromLine}–${node.toLine}) — ${node.description}`,
      ),
    ),
    list(
      'Опирается на',
      page.dependsOn.map((item) => `${item.relPath} — ${item.purpose}`),
    ),
    list(
      'Чему служит',
      page.usedBy.map((item) => `${item.relPath} — ${item.purpose}`),
    ),
    list('Внешние зависимости', page.externals),
    list(
      'Проверено против кода',
      page.claims.map(
        (claim) =>
          `${claim.statement} [${claim.evidence
            .map((item) => `${item.relPath}:${item.fromLine}–${item.toLine}`)
            .join(', ')}]`,
      ),
    ),
    list(
      'Как это работает в связке',
      page.connections.map((item) => `${item.question} — ${item.answer}`),
    ),
    page.placement ? `Место в порядке изучения: ${page.placement}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

/**
 * Категория как отдельная запись корпуса.
 *
 * Без неё на вопрос «что у нас отвечает за X» Вики отвечала бы перечислением
 * файлов, хотя готовый ответ про X уже написан Синтетиком. Категории идут
 * в корпус первыми: вопросы чаще про назначение, чем про конкретный файл.
 */
function categoryEntry(category: RawCategory): CorpusPage {
  const text = [
    `# Категория: ${category.name}`,
    category.parent ? `Входит в: ${category.parent}` : '',
    category.rationale ? `Признак объединения: ${category.rationale}` : '',
    category.summary,
    category.keyPoints.length > 0
      ? `Существенное:\n${category.keyPoints.map((p) => `- ${p}`).join('\n')}`
      : '',
    category.children.length > 0 ? `Подкатегории: ${category.children.join(', ')}` : '',
    `Составлена из: ${category.coveredParts.join(', ')}`,
  ]
    .filter(Boolean)
    .join('\n');

  return {
    path: `категория: ${category.name}`,
    title: category.name,
    summary: category.rationale || category.summary.slice(0, 160),
    text,
  };
}

/** Потолок на исходник: один минифицированный файл иначе съедает весь контекст. */
const MAX_RAW_CHARS = 40_000;

const rawCache = new Map<string, string>();

/**
 * Исходник читается лениво и кэшируется.
 *
 * Раньше читались все файлы проекта при старте сервиса, хотя в контекст
 * попадают от силы шесть. На сотне файлов это лишняя работа, на тысяче —
 * заметная задержка и память впустую. Потолок нужен отдельно: один большой
 * файл вытеснил бы из контекста все остальные.
 */
function readSource(projectDir: string, relPath: string): string {
  const cached = rawCache.get(relPath);
  if (cached !== undefined) return cached;

  let text: string;
  try {
    text = readFileSync(join(projectDir, relPath), 'utf8');
  } catch {
    // Файл мог быть удалён после генерации документации. Это не ошибка
    // сервиса: страница о нём всё ещё осмысленна, просто без исходника.
    text = '';
  }

  const capped =
    text.length > MAX_RAW_CHARS
      ? `${text.slice(0, MAX_RAW_CHARS)}
…[исходник обрезан]`
      : text;

  rawCache.set(relPath, capped);

  return capped;
}

function toCorpus(doc: RawDocumentation, projectDir: string): CorpusPage[] {
  const overview: CorpusPage = {
    path: OVERVIEW_PATH,
    title: doc.project,
    summary: doc.purpose,
    text: doc.overview,
  };

  const pages = Object.values(doc.pages).map((page) => ({
    path: page.relPath,
    title: page.relPath,
    summary: `${page.groups.length > 0 ? `[${page.groups.join(', ')}] ` : ''}${page.purpose}`,
    text: renderPage(page),
    get raw(): string {
      return readSource(projectDir, page.relPath);
    },
  }));

  const categories = (doc.categories ?? []).map(categoryEntry);

  return [overview, ...categories, ...pages];
}

/** Читает документацию. `projectDir` — корень проекта, не представления. */
export async function loadCorpus(projectDir: string): Promise<CorpusPage[]> {
  const path = join(projectDir, REPRESENTATION_DIR, DOCUMENTATION_FILE);

  try {
    const raw = await readFile(path, 'utf8');

    return toCorpus(JSON.parse(raw) as RawDocumentation, projectDir);
  } catch {
    // Документации нет или она повреждена: пустой корпус честнее исключения —
    // сервис поднимется и скажет об этом в ответе на первый же вопрос.
    return [];
  }
}

/**
 * Оглавление для маршрутизатора: по строке на часть системы.
 *
 * Категория в начале строки существенна: по ней модель отбирает части,
 * относящиеся к спрошенной области, не угадывая её по техническому имени файла.
 */
export function renderCatalog(pages: CorpusPage[]): string {
  return pages.map((page) => `- ${page.path} — ${page.summary}`).join('\n');
}

/**
 * Перечень всего, что есть, без описаний.
 *
 * Отвечающий видит подробно лишь несколько выбранных страниц, и на вопрос
 * «что вообще есть в проекте» честно отвечал, что полного списка у него нет.
 * Список при этом существовал — его показывали только маршрутизатору.
 * Здесь он отдаётся и отвечающему: без описаний он дёшев, а разницу между
 * «этого нет в проекте» и «этого нет в моей выборке» убирает полностью.
 */
export function renderInventory(pages: CorpusPage[]): string {
  return pages.map((page) => `- ${page.path}`).join('\n');
}
