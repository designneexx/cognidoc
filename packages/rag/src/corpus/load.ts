import { documentNodes, indexedNode } from './nodeGraph';
import { renderBrief, renderCategory, renderPage } from './render';
import { describeSourceRoot, resolveSourceRoot } from './root';
import { readSource, type SourceCache } from './source';
import type { CorpusPage, CorpusSource, RawDocumentation, RawNode } from './types';

export type { CorpusSource };

/**
 * Корпус из документации и ленивый доступ к исходникам.
 *
 * Документация сюда приходит уже прочитанной — из базы. Файл
 * `documentation.json` остался только артефактом генерации, и читает его
 * лишь команда импорта (`./artifact`). С диска здесь читаются исходники
 * проекта: их кода в документации нет, и показывать его нужно по требованию.
 *
 * Исходники читаются по запросу и кэшируются по пути. Прежде чтение было
 * синхронным и не кэшированным: на каждую связь каждой сущности делался
 * отдельный readFileSync того же файла. В корпусе этого проекта 3872 связи,
 * и одна только страница адаптеров стоила 355 полных чтений файла — всё это
 * внутри обработчика HTTP. Кэш убирает разницу между «прочитать файл» и
 * «прочитать файл повторно», а она здесь и была источником задержки.
 */

const OVERVIEW_PATH = 'Обзор проекта';
export const CATEGORY_PREFIX = 'возможность: ';

type LineCache = Map<string, string[]>;

function splitLines(text: string): string[] {
  return text.split(/\r?\n/);
}

/**
 * Разбирает JSON-текст документации.
 *
 * Проверяется только каркас: документацию пишет другой пакет, и жёсткая
 * схема здесь роняла бы сервис на первом же новом поле ядра.
 */
export function parseDocumentation(text: string): RawDocumentation {
  const parsed = JSON.parse(text) as RawDocumentation;

  if (!parsed || typeof parsed.pages !== 'object' || parsed.pages === null) {
    throw new Error('это не документация cognidoc: нет поля pages');
  }

  return parsed;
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

/**
 * Тест — часть проекта, а не шум.
 *
 * Прежде тестовые страницы отсеивались здесь же, и связь «код ↔ тест» не
 * существовала ни в корпусе, ни в карте: вопрос о проверках упирался в
 * документацию, из которой проверки удалены. Отсеиваются только артефакты,
 * по которым отвечать бессмысленно.
 */
const TEST_MARKERS = ['__tests__/', '.test.', '.spec.', '/test/', '/tests/'];

export function isTestPath(relPath: string): boolean {
  const normalized = relPath.split('\\').join('/').toLowerCase();

  return (
    TEST_MARKERS.some((marker) => normalized.includes(marker)) ||
    normalized.startsWith('test/') ||
    normalized.startsWith('tests/')
  );
}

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
export function toPages(
  doc: RawDocumentation,
  projectDir: string,
  sources: SourceCache = new Map(),
): CorpusPage[] {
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

  const records = documentNodes(doc);
  const pages: CorpusPage[] = Object.values(doc.pages)
    .filter((page) => !isNoise(page.relPath))
    .map((page) => {
      const nodes = records
        ? (page.nodes ?? []).map((node) => indexedNode(node, records))
        : (page.nodes ?? []);
      const capabilities = [...new Set([...(page.groups ?? []), ...capabilitiesOfNodes(nodes)])];
      const hypotheses =
        records &&
        nodes.flatMap((node) =>
          node.id ? (records.get(node.id)?.notes.flatMap((item) => item.link ?? []) ?? []) : [],
        );

      return {
        path: page.relPath,
        title: page.title ?? page.relPath,
        summary: `${(page.groups ?? []).length > 0 ? `[${(page.groups ?? []).join(', ')}] ` : ''}${page.purpose ?? ''}`,
        text: renderPage(records ? { ...page, nodes } : page),
        brief: renderBrief(page.title ?? page.relPath, page.purpose ?? '', capabilities, nodes),
        get raw(): string {
          return readSource(projectDir, page.relPath, sources).text;
        },
        get rawState() {
          return readSource(projectDir, page.relPath, sources).status;
        },
        nodes,
        ...(hypotheses?.length ? { hypotheses } : {}),
        dependsOn: (page.dependsOn ?? []).map((neighbour) => neighbour.relPath),
        usedBy: (page.usedBy ?? []).map((neighbour) => neighbour.relPath),
        capabilities,
        kind: 'page' as const,
      };
    });

  return [overview, ...categories, ...pages];
}

/**
 * Корпус из документации. `undefined` — документации ещё нет: корпус пуст,
 * и сервис сам скажет об этом в ответе на первый вопрос.
 */
export function corpusOf(doc: RawDocumentation | undefined, projectDir: string): CorpusSource {
  const cache: LineCache = new Map();
  // Один кэш исходников на корпус: иначе lines() и ленивый raw читали бы
  // тот же файл независимо, и кэш существовал бы только по названию.
  const sources: SourceCache = new Map();

  /**
   * Каталог исходников проверяется по путям корпуса, а не берётся на веру.
   * Документация из базы принадлежит тому проекту, откуда её сгенерировали,
   * а сервис может работать из другого каталога — и тогда каждый `relPath`
   * указывает в пустоту при том, что файлы существуют.
   */
  const chosen = resolveSourceRoot(projectDir, doc);
  const note = describeSourceRoot(chosen, projectDir, doc?.rootDir);
  if (note) process.stderr.write(note);

  const root = chosen.root;

  const lines = (relPath: string): string[] => {
    const cached = cache.get(relPath);
    if (cached) return cached;

    cache.set(relPath, splitLines(readSource(root, relPath, sources).text));

    return cache.get(relPath) ?? [];
  };

  return {
    pages: doc ? toPages(doc, root, sources) : [],
    lines,
    slice(relPath: string, fromLine: number, toLine: number): string {
      return lines(relPath)
        .slice(fromLine - 1, toLine)
        .join('\n');
    },
  };
}

/**
 * Что публикуется в индекс: документация целиком и страницы для векторов.
 *
 * `generatedAt` обязателен: по нему поколение получает имя и решается,
 * нужна ли переиндексация. Документация без него — из старого генератора.
 */
export function syncInputOf(
  text: string,
  projectDir: string,
): { documentation: string; generatedAt: string; pages: CorpusPage[]; nodeGraph?: true } {
  const doc = parseDocumentation(text);
  if (!doc.generatedAt) {
    throw new Error('в документации нет generatedAt — перегенерируй её');
  }

  // Индексация читает те же исходники, что и ответы: `package.json` и конфиги
  // попадают в векторы текстом, и неверный корень молча лишал бы их содержимого.
  const root = resolveSourceRoot(projectDir, doc).root;

  return {
    documentation: text,
    generatedAt: doc.generatedAt,
    pages: toPages(doc, root),
    ...(doc.generation?.nodeGraph ? { nodeGraph: true } : {}),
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
