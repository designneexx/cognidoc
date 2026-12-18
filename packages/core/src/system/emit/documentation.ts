import type { NodeGraph } from '@cognidoc/contracts';
import type {
  Capability,
  Component,
  DependencyGraph,
  EntityRelation,
  EpistemicVerdict,
  FileNode,
  FileRepresentation,
  SynthesisNode,
} from '../../types';
import type { ClaimMetrics } from '../claims';
import type { GenerationMetadata } from '../orchestration/generation';
import type { TracedBoundary } from '../orchestration/run/boundary';
import { nodeKey } from './capabilities';
import { buildCategories, rootCategories, type CategoryNode, type DocCategory } from './categories';
import { describePage } from './page';

/**
 * SystemModel. Опубликованная документация как данные.
 *
 * Прежде страницы собирались в markdown прямо здесь, и единый формат держался
 * на дисциплине: каждый раздел печатала своя ветка, и достаточно было одного
 * `if`, чтобы одна страница стала непохожа на другую. Теперь формат — это тип:
 * у всех страниц одни и те же поля, а как их показать, решает одно место во
 * фронте. Расхождение стилистики стало невыразимым, а не маловероятным.
 *
 * Сюда попадает только результат. Непроверенные утверждения, нерешённые
 * вопросы, замечания Критика и отчёт о работе авторов остаются в артефакте
 * прогона: читателю документации они неотличимы от знания, а значит вредны.
 *
 * Категории задаются возможностями, а не файлами: назначение сущности не
 * совпадает с назначением файла, в котором она объявлена, — поэтому один файл
 * попадает в столько категорий, сколько у его сущностей назначений.
 */

export const DOCUMENTATION_FILE = 'documentation.json';

/**
 * Адрес части системы в веб-приложении.
 *
 * Живёт здесь, а не во фронте, потому что ссылки на части системы попадают
 * в обзор, который пишет модель: ей нужно отдать готовый адрес, а не правило
 * его построения. Путь исходника и есть идентификатор — отображать его в
 * имя страницы больше не нужно, и сломаться на этом негде.
 */
export function pageRoute(relPath: string): string {
  return `/page/${encodeURIComponent(relPath)}`;
}

export type DocEvidence = { relPath: string; fromLine: number; toLine: number };

export type DocClaim = { statement: string; evidence: DocEvidence[] };

/** Ответ на вопрос, который из одного файла не виден: связь, подтверждённая кодом. */
export type DocConnection = { question: string; answer: string; evidence: DocEvidence[] };

export type DocNeighbour = { relPath: string; purpose: string };

/**
 * Верхнеуровневая сущность файла: участок кода целиком, с описанием.
 * Прошла машинную проверку ссылки на строки — иначе её бы здесь не было.
 */
export type DocNode = {
  id?: string;
  name: string;
  kind: string;
  description: string;
  /** Развёрнутое описание роли в системе: где задействован и чем рискует. */
  detail?: string;
  /** Метки назначения: по ним видно узлы со схожим функционалом. */
  tags: string[];
  /** Возможности, которым служит сущность. По ним она попадает в категории. */
  capabilities: string[];
  /**
   * Смысловое имя: что сущность делает, на языке читателя. В навигации
   * показывается оно, а имя из кода — под ним, мелким шрифтом.
   */
  label?: string;
  /** На чём держится отнесение к категории: путь, содержание или имя от модели. */
  categoryBasis?: 'path' | 'content' | 'model' | 'insufficient';
  relPath: string;
  fromLine: number;
  toLine: number;
  dependencies: EntityRelation[];
  dependents: EntityRelation[];
  declaration?: string;
  selfDescriptveness?: number;
};

export type DocPage = {
  relPath: string;
  name: string;
  /** Человеческое имя части. Заголовок страницы и подпись в навигации. */
  title: string;
  /**
   * Категории, назвавшие эту часть своей. Их может быть несколько: часть
   * нередко служит нескольким назначениям, и выбор одного был бы произволом.
   */
  groups: string[];
  /** Роль в системе: основание, контракт, механизм, сборка, периферия. */
  kind: string;
  layer: number;
  purpose: string;
  responsibilities: string[];
  entities: string[];
  /** Из чего файл состоит: сущности, пережившие проверку. */
  nodes: DocNode[];
  /** Зачем файлу его зависимости — объяснение вместо перечня. */
  whyDepends?: string;
  /** Как файлом пользуются другие части системы. */
  howUsed?: string;
  /** Что нужно понимать до этого файла и почему. */
  whatPresupposed?: string;
  /** Почему эту часть изучают именно здесь по порядку. */
  placement?: string;
  presupposes: string[];
  dependsOn: DocNeighbour[];
  usedBy: DocNeighbour[];
  externals: string[];
  claims: DocClaim[];
  connections: DocConnection[];
  /** Файлы, с которыми этот образует цикл: порознь они не объяснимы. */
  cycleWith: string[];
};

export type { DocCategory } from './categories';

export type Documentation = {
  nodeGraph?: NodeGraph;
  generation?: GenerationMetadata;
  project: string;
  purpose: string;
  generatedAt: string;
  /**
   * Абсолютный корень, от которого считались `relPath`.
   *
   * Без него потребитель не может отличить «файла нет» от «читаю не тот
   * каталог»: документация живёт в базе отдельно от исходников, и сервис
   * не обязан запускаться из каталога проекта.
   */
  rootDir?: string;
  /** Обзор от Писателя: единственная проза, написанная моделью целиком. */
  overview: string;
  summary: { files: number; groups: number; layers: number; verifiedClaims: number };
  categories: DocCategory[];
  /** Имена категорий верхнего уровня: с них начинается навигация. */
  roots: string[];
  pages: Record<string, DocPage>;
};

export type DocumentationInput = {
  nodeGraph?: NodeGraph;
  generation?: GenerationMetadata;
  documented: FileNode[];
  graph: DependencyGraph;
  /** Словарь возможностей: он задаёт категории и признак объединения. */
  capabilities: Capability[];
  metrics: ClaimMetrics;
  representations: Map<string, FileRepresentation>;
  verdicts: Map<string, EpistemicVerdict>;
  componentByFile: Map<string, Component>;
  fileById: Map<string, FileNode>;
  layerOfFile: Map<string, number>;
  /** Свёртки групп от Синтетика: из них берутся описания категорий. */
  synthesis: SynthesisNode[];
  layerCount: number;
  overview: string;
  projectName: string;
  purpose: string;
  /** Корень, от которого считались пути: читателю нужен для доступа к исходникам. */
  rootDir?: string;
  /** Переходы между пакетами и сервисами: вкладываются в связи узлов страницы. */
  boundaries: TracedBoundary[];
};

/** Все опубликованные сущности с адресами: из них собираются категории. */
function categoryNodes(input: DocumentationInput): CategoryNode[] {
  return [...input.representations.values()].flatMap((representation) =>
    (representation.nodes ?? []).map((node) => ({
      key: nodeKey(node),
      name: node.name,
      ...(node.owner ? { owner: node.owner } : {}),
      kind: node.kind,
      description: node.description,
      relPath: node.relPath,
      fromLine: node.fromLine,
      toLine: node.toLine,
      tags: node.tags ?? [],
      /**
       * Здесь передаётся то, что назвала модель, — сырьё для классификации.
       * Проверку оснований и итоговую категорию ставит buildCategories:
       * классификация живёт в одной точке, иначе страница и навигация
       * показали бы разные категории для одного узла.
       */
      capabilities: node.capabilities ?? [],
      ...(node.label ? { label: node.label } : {}),
    })),
  );
}

export function buildDocumentation(input: DocumentationInput): Documentation {
  const categories = buildCategories({
    capabilities: input.capabilities,
    nodes: categoryNodes(input),
    synthesis: input.synthesis,
    allParts: input.documented.map((file) => file.relPath),
  });

  const pages = input.documented
    .map((file) =>
      describePage({
        file,
        ...(input.nodeGraph ? { nodeGraph: true } : {}),
        graph: input.graph,
        representations: input.representations,
        verdicts: input.verdicts,
        componentByFile: input.componentByFile,
        fileById: input.fileById,
        layerOfFile: input.layerOfFile,
        categories,
        boundaries: input.boundaries,
      }),
    )
    .sort((left, right) => left.layer - right.layer || left.relPath.localeCompare(right.relPath));

  return {
    ...(input.generation ? { generation: input.generation } : {}),
    ...(input.nodeGraph ? { nodeGraph: input.nodeGraph } : {}),
    project: input.projectName,
    purpose: input.purpose,
    generatedAt: new Date().toISOString(),
    ...(input.rootDir ? { rootDir: input.rootDir } : {}),
    overview: input.overview.trim(),
    summary: {
      files: pages.length,
      groups: categories.length,
      layers: input.layerCount,
      verifiedClaims: pages.reduce((total, page) => total + page.claims.length, 0),
    },
    categories,
    roots: rootCategories(categories),
    pages: Object.fromEntries(pages.map((page) => [page.relPath, page])),
  };
}

export function renderDocumentation(input: DocumentationInput): string {
  return `${JSON.stringify(buildDocumentation(input), null, 2)}\n`;
}
