/**
 * Документация как данные.
 *
 * Единственный источник для всего приложения: core записывает один файл,
 * фронт читает один файл. Markdown-страниц, относительных ссылок между ними
 * и файлового дерева больше нет — вместе с ними нет и расхождения между тем,
 * как документация разложена, и тем, как она устроена по смыслу.
 */

export type DocEvidence = { relPath: string; fromLine: number; toLine: number };
export type DocClaim = { statement: string; evidence: DocEvidence[] };
export type DocConnection = { question: string; answer: string; evidence: DocEvidence[] };
export type DocNeighbour = { relPath: string; purpose: string };
export type DocNode = {
  name: string;
  kind: string;
  description: string;
  /** Развёрнутое описание роли в системе. */
  detail?: string;
  /** Метки назначения: по ним видны узлы со схожим функционалом. */
  tags: string[];
  /**
   * Возможности, которым служит сущность. Именно они, а не файл, задают
   * категорию: у сущностей одного файла назначения бывают разные.
   */
  capabilities?: string[];
  relPath: string;
  fromLine: number;
  toLine: number;
  // new field
  implementationDetails: string;
  dependencies: EntityRelation[];
  dependents: EntityRelation[];
};

export type EntityRelation = {
  name: string;
  relPath: string;
  fromLine: number;
  toLine: number;
  usages: { relPath: string; line: number; text: string }[];
};

export type DocPage = {
  relPath: string;
  name: string;
  /** Человеческое имя части: «Автор-инженер», а не путь к файлу. */
  title: string;
  groups: string[];
  kind: string;
  layer: number;
  purpose: string;
  responsibilities: string[];
  entities: string[];
  nodes: DocNode[];
  whyDepends?: string;
  howUsed?: string;
  whatPresupposed?: string;
  placement?: string;
  presupposes: string[];
  dependsOn: DocNeighbour[];
  usedBy: DocNeighbour[];
  externals: string[];
  claims: DocClaim[];
  connections: DocConnection[];
  cycleWith: string[];
};

/** Сущность в составе категории: адрес и назначение. */
export type DocCategoryNode = {
  key: string;
  name: string;
  kind: string;
  description: string;
  relPath: string;
  fromLine: number;
  toLine: number;
  tags: string[];
  /** Смысловое имя: что сущность делает, на языке читателя. */
  label?: string;
  /** На чём держится отнесение к категории. */
  basis?: 'path' | 'content' | 'insufficient';
};

export type DocCategory = {
  name: string;
  rationale: string;
  parent?: string;
  children: string[];
  /** Описание категории, написанное Синтетиком при свёртке группы. */
  summary: string;
  keyPoints: string[];
  /** Ограничения и риски возможности. */
  constraints: string[];
  /** Части, отнесённые непосредственно сюда. */
  parts: string[];
  /** Всё, что вошло в категорию, включая части подкатегорий. */
  coveredParts: string[];
  /** Сущности возможности: то, ради чего категория существует. */
  nodes: DocCategoryNode[];
};

export type Documentation = {
  project: string;
  purpose: string;
  generatedAt: string;
  overview: string;
  summary: { files: number; groups: number; layers: number; verifiedClaims: number };
  categories: DocCategory[];
  roots: string[];
  pages: Record<string, DocPage>;
};

/**
 * Файл документации подключается ссылкой, а не содержимым.
 *
 * `import ... from '...json'` и `import.meta.glob(..., { eager: true })`
 * втягивают весь JSON в бандл: на этом проекте — почти семь мегабайт в общем
 * куске, который браузер обязан скачать и разобрать до первого экрана,
 * причём независимо от того, откроют ли документацию вовсе.
 *
 * `query: '?url'` отдаёт только адрес файла. Сам JSON приезжает отдельным
 * запросом в `loadDocumentation()` — до первого рендера, но вне JS-бандла.
 * Браузер при этом ещё и кэширует его отдельно от кода.
 */
const SOURCE = import.meta.glob('../../../../philosophy-represenation/documentation.json', {
  query: '?url',
  import: 'default',
  eager: true,
}) as Record<string, string>;

/**
 * Документация. Появляется после `loadDocumentation()`; до этого —
 * `undefined`, и интерфейс честно показывает «не создана».
 */
export let DOC: Documentation | undefined;

let loading: Promise<void> | undefined;

/**
 * Загружает документацию один раз.
 *
 * Ошибка загрузки не пробрасывается: отсутствие представления — штатное
 * состояние проекта, который ещё не разбирали, а не сбой приложения.
 * Показать пустой экран из-за этого было бы хуже, чем показать обзор
 * с подписью «документация не создана».
 */
export function loadDocumentation(): Promise<void> {
  loading ??= (async () => {
    const url = Object.values(SOURCE)[0];
    if (!url) return;

    try {
      const response = await fetch(url);
      if (!response.ok) return;

      DOC = (await response.json()) as Documentation;
    } catch {
      // Сеть или битый файл: интерфейс остаётся в состоянии «не создана».
    }
  })();

  return loading;
}

export function findPage(relPath: string): DocPage | undefined {
  return DOC?.pages[relPath];
}

export function allPages(): DocPage[] {
  return Object.values(DOC?.pages ?? {});
}

export function categoryRoute(name: string): string {
  return `/category/${encodeURIComponent(name)}`;
}

export function findCategory(name: string): DocCategory | undefined {
  return DOC?.categories.find((category) => category.name === name);
}

/** Подкатегории по имени родителя. */
export function childrenOf(name?: string): DocCategory[] {
  return (DOC?.categories ?? []).filter((category) => category.parent === name);
}

/** Якорь сущности на странице файла: по нему ведёт ссылка из навигации. */
export function nodeAnchor(name: string): string {
  return `node-${encodeURIComponent(name)}`;
}

export function routeOf(relPath: string): string {
  return `/page/${encodeURIComponent(relPath)}`;
}

/** Человеческие имена ролей: kind приходит от Эпистемолога по-английски. */
const KIND_LABELS: Record<string, string> = {
  foundation: 'основание',
  contract: 'контракт',
  mechanism: 'механизм',
  composition: 'сборка',
  periphery: 'периферия',
};

export function kindLabel(kind: string): string {
  return KIND_LABELS[kind] ?? kind;
}
