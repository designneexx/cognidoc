import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'pathe';
import { renderBrief, renderCategory, renderPage } from './render';
import type { CorpusPage, RawDocumentation, RawNode } from './types';

/**
 * Чтение корпуса и ленивый доступ к исходникам.
 *
 * Исходники читаются по запросу и кэшируются по пути. Прежде чтение было
 * синхронным и не кэшированным: на каждую связь каждой сущности делался
 * отдельный readFileSync того же файла. В корпусе этого проекта 3872 связи,
 * и одна только страница адаптеров стоила 355 полных чтений файла — всё это
 * внутри обработчика HTTP. Кэш убирает разницу между «прочитать файл» и
 * «прочитать файл повторно», а она здесь и была источником задержки.
 */

export const REPRESENTATION_DIR = 'philosophy-represenation';
const DOCUMENTATION_FILE = 'documentation.json';

/** Потолок на исходник: один минифицированный файл иначе съедает весь контекст. */
const MAX_RAW_CHARS = 40_000;

const OVERVIEW_PATH = 'Обзор проекта';
export const CATEGORY_PREFIX = 'возможность: ';

type LineCache = Map<string, string[]>;

export type CorpusSource = {
  pages: CorpusPage[];
  /** Строки файла по пути: одно чтение на файл за прогон. */
  lines(relPath: string): string[];
  /** Участок кода по номерам строк, 1-based включительно. */
  slice(relPath: string, fromLine: number, toLine: number): string;
};

function splitLines(text: string): string[] {
  return text.split(/\r?\n/);
}

/** Читает документацию. Возвращает пустой корпус, если её ещё не сгенерировали. */
export async function loadDocumentation(projectDir: string): Promise<RawDocumentation | undefined> {
  try {
    const raw = await readFile(join(projectDir, REPRESENTATION_DIR, DOCUMENTATION_FILE), 'utf8');

    return JSON.parse(raw) as RawDocumentation;
  } catch {
    // Документации нет или она повреждена: пустой корпус честнее исключения —
    // сервис поднимется и скажет об этом в ответе на первый же вопрос.
    return undefined;
  }
}

function rawSource(projectDir: string, relPath: string, cache: Map<string, string>): string {
  const cached = cache.get(relPath);
  if (cached !== undefined) return cached;

  let text: string;
  try {
    text = readFileSync(join(projectDir, relPath), 'utf8');
  } catch {
    // Файл мог быть удалён после генерации: страница о нём всё ещё осмысленна.
    text = '';
  }

  const capped =
    text.length > MAX_RAW_CHARS ? `${text.slice(0, MAX_RAW_CHARS)}\n…[исходник обрезан]` : text;
  cache.set(relPath, capped);

  return capped;
}

function capabilitiesOfNodes(nodes: RawNode[]): string[] {
  return [...new Set(nodes.flatMap((node) => node.capabilities ?? []))];
}

/**
 * Файлы, по которым не отвечают.
 *
 * Документация описывает всё, что core прочитал, включая `.gitignore`,
 * `package-lock.json` и резервные копии. На вопрос, ответа на который нет
 * в корпусе, отбор возвращал именно их: единственные единицы, где нашлось
 * хоть какое-то слово. Ответ получался правдоподобным и бесполезным.
 * Роль таких файлов видна из пути, и решать это кодом дешевле, чем моделью.
 */
const NOISE = [
  '__tests__',
  '.test.',
  '.spec.',
  '.bak',
  'package-lock.json',
  'yalc.lock',
  '.gitignore',
  '.prettierrc',
  '.npmrc',
  '.mcp.json',
  'settings.local.json',
  '.yalc/',
];

function isNoise(relPath: string): boolean {
  const normalized = relPath.split('\\').join('/');

  return NOISE.some((marker) => normalized.includes(marker));
}

/**
 * Корпус из уже прочитанного документа.
 *
 * Экспортируется, потому что тем же преобразованием пользуется индексация в
 * PostgreSQL: повторять правила отбора страниц в отдельном загрузчике значило
 * бы завести вторую правду о том, что попадает в корпус и что отсеяно как шум.
 */
export function toPages(doc: RawDocumentation, projectDir: string): CorpusPage[] {
  const rawCache = new Map<string, string>();

  const overview: CorpusPage = {
    path: OVERVIEW_PATH,
    title: doc.project,
    summary: doc.purpose ?? '',
    text: doc.overview ?? '',
    brief: `Обзор проекта: ${doc.purpose ?? doc.project}`,
    nodes: [],
    capabilities: [],
    kind: 'overview',
  };

  const categories: CorpusPage[] = (doc.categories ?? []).map((category) => ({
    path: `${CATEGORY_PREFIX}${category.name}`,
    title: category.name,
    summary: `${category.rationale ?? ''} ${category.summary ?? ''}`.trim().slice(0, 240),
    text: renderCategory(category),
    brief: [
      `Возможность: ${category.name}`,
      category.rationale ? `Признак: ${category.rationale}` : '',
      (category.nodes ?? []).length > 0
        ? `Сущности: ${(category.nodes ?? [])
            .slice(0, 10)
            .map((node) => `${node.name} — ${node.relPath}`)
            .join('; ')}`
        : '',
    ]
      .filter(Boolean)
      .join('\n'),
    nodes: [],
    capabilities: [category.name],
    kind: 'category',
  }));

  const pages: CorpusPage[] = Object.values(doc.pages)
    .filter((page) => !isNoise(page.relPath))
    .map((page) => {
      const nodes = page.nodes ?? [];
      const capabilities = [...new Set([...(page.groups ?? []), ...capabilitiesOfNodes(nodes)])];

      return {
        path: page.relPath,
        title: page.title ?? page.relPath,
        summary: `${(page.groups ?? []).length > 0 ? `[${(page.groups ?? []).join(', ')}] ` : ''}${page.purpose ?? ''}`,
        text: renderPage(page),
        brief: renderBrief(page.title ?? page.relPath, page.purpose ?? '', capabilities, nodes),
        get raw(): string {
          return rawSource(projectDir, page.relPath, rawCache);
        },
        nodes,
        capabilities,
        kind: 'page' as const,
      };
    });

  return [overview, ...categories, ...pages];
}

export async function loadCorpus(projectDir: string): Promise<CorpusSource> {
  const doc = await loadDocumentation(projectDir);
  const cache: LineCache = new Map();
  // Один кэш исходников на корпус: иначе lines() и ленивый raw читали бы
  // тот же файл независимо, и кэш существовал бы только по названию.
  const sources = new Map<string, string>();

  const lines = (relPath: string): string[] => {
    const cached = cache.get(relPath);
    if (cached) return cached;

    cache.set(relPath, splitLines(rawSource(projectDir, relPath, sources)));

    return cache.get(relPath) ?? [];
  };

  return {
    pages: doc ? toPages(doc, projectDir) : [],
    lines,
    slice(relPath: string, fromLine: number, toLine: number): string {
      return lines(relPath)
        .slice(fromLine - 1, toLine)
        .join('\n');
    },
  };
}

/** Перечень всего, что есть в корпусе, без описаний: дёшево и снимает «этого нет в проекте». */
export function renderInventory(pages: CorpusPage[]): string {
  return pages.map((page) => `- ${page.path}`).join('\n');
}

/** Оглавление: путь, название и назначение одной строкой на единицу корпуса. */
export function renderCatalog(pages: CorpusPage[]): string {
  return pages.map((page) => `- ${page.path} — ${page.title}: ${page.summary}`).join('\n');
}
