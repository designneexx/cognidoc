import type {
  Claim,
  Classification,
  Component,
  DependencyGraph,
  EntityRelation,
  EpistemicVerdict,
  Evidence,
  FileNode,
  FileRepresentation,
  SynthesisNode,
} from '../../types';
import { isEstablished, type ClaimMetrics } from '../claims';
import { buildCategories, categoriesOfPart, rootCategories, type DocCategory } from './categories';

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
  name: string;
  kind: string;
  description: string;
  /** Развёрнутое описание роли в системе: где задействован и чем рискует. */
  detail?: string;
  /** Метки назначения: по ним видно узлы со схожим функционалом. */
  tags: string[];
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
  project: string;
  purpose: string;
  generatedAt: string;
  /** Обзор от Писателя: единственная проза, написанная моделью целиком. */
  overview: string;
  summary: { files: number; groups: number; layers: number; verifiedClaims: number };
  categories: DocCategory[];
  /** Имена категорий верхнего уровня: с них начинается навигация. */
  roots: string[];
  pages: Record<string, DocPage>;
};

export type DocumentationInput = {
  documented: FileNode[];
  graph: DependencyGraph;
  classification: Classification;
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
};

function toEvidence(items: Evidence[]): DocEvidence[] {
  return items.map((item) => ({
    relPath: item.relPath,
    fromLine: item.fromLine,
    toLine: item.toLine,
  }));
}

/** Только подтверждённое: опровергнутое и непроверенное в публикацию не идут. */
function publishableClaims(claims: Claim[]): DocClaim[] {
  return claims
    .filter(isEstablished)
    .map((claim) => ({ statement: claim.statement, evidence: toEvidence(claim.evidence) }));
}

function neighbours(
  input: DocumentationInput,
  file: FileNode,
  direction: 'dependencies' | 'dependents',
): DocNeighbour[] {
  const byPath = new Map<string, string>();

  for (const otherId of input.graph[direction].get(file.id) ?? []) {
    const other = input.fileById.get(otherId);
    if (!other || other.relPath === file.relPath) continue;

    const component = input.componentByFile.get(otherId);
    const representation = component ? input.representations.get(component.id) : undefined;
    byPath.set(other.relPath, representation?.purpose ?? '');
  }

  return [...byPath]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([relPath, purpose]) => ({ relPath, purpose }));
}

function describePage(
  input: DocumentationInput,
  file: FileNode,
  categories: DocCategory[],
): DocPage {
  const component = input.componentByFile.get(file.id);
  const representation = component ? input.representations.get(component.id) : undefined;
  const verdict = component ? input.verdicts.get(component.id) : undefined;
  const answered = (representation?.resolved ?? []).filter((item) => item.answered);

  return {
    relPath: file.relPath,
    name: file.name,
    title: titleOf(representation, file),
    groups: categoriesOfPart(categories, file.relPath),
    kind: verdict?.kind ?? 'unknown',
    layer: input.layerOfFile.get(file.id) ?? 0,
    purpose: representation?.purpose ?? '',
    responsibilities: representation?.responsibilities ?? [],
    entities: representation?.entities ?? [],
    nodes: (representation?.nodes ?? []).map((node) => ({ ...node, tags: node.tags ?? [] })),
    whyDepends: representation?.whyDepends,
    howUsed: representation?.howUsed,
    whatPresupposed: representation?.whatPresupposed,
    placement: verdict?.reason,
    presupposes: verdict?.presupposes ?? [],
    dependsOn: neighbours(input, file, 'dependencies'),
    usedBy: neighbours(input, file, 'dependents'),
    externals: input.graph.externals.get(file.id) ?? [],
    claims: publishableClaims(representation?.claims ?? []),
    connections: answered.map((item) => ({
      question: item.question.replace(/\?+$/, ''),
      answer: item.answer,
      evidence: toEvidence(item.evidence),
    })),
    cycleWith:
      component?.isCycle === true
        ? (representation?.relPaths ?? []).filter((relPath) => relPath !== file.relPath)
        : [],
  };
}

/**
 * Имя части с проверкой на вменяемость.
 *
 * Модель иногда отвечает на «как называется» целым предложением. В подписи
 * меню это ломает вёрстку и перестаёт быть именем, поэтому слишком длинный
 * ответ отбрасывается в пользу имени файла: хуже читается, но честно
 * выглядит как адрес, а не притворяется названием.
 */
const TITLE_LIMIT = 70;

function titleOf(representation: FileRepresentation | undefined, file: FileNode): string {
  const title = representation?.title?.trim() ?? '';

  return title.length > 0 && title.length <= TITLE_LIMIT ? title : file.name;
}

/** Пути всех файлов компоненты: категории собираются из файлов, не из id. */
function pathsByComponent(input: DocumentationInput): Map<string, string[]> {
  const paths = new Map<string, string[]>();

  for (const file of input.documented) {
    const component = input.componentByFile.get(file.id);
    if (!component) continue;

    paths.set(component.id, [...(paths.get(component.id) ?? []), file.relPath]);
  }

  return paths;
}

export function buildDocumentation(input: DocumentationInput): Documentation {
  const categories = buildCategories({
    classification: input.classification,
    synthesis: input.synthesis,
    pathsOfComponent: pathsByComponent(input),
    allParts: input.documented.map((file) => file.relPath),
  });

  const pages = input.documented
    .map((file) => describePage(input, file, categories))
    .sort((left, right) => left.layer - right.layer || left.relPath.localeCompare(right.relPath));

  return {
    project: input.projectName,
    purpose: input.purpose,
    generatedAt: new Date().toISOString(),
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
