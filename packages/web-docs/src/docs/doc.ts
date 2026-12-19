import type { NodeGraph } from '@cognidoc/contracts';
import { useSyncExternalStore } from 'react';

/**
 * Документация как данные.
 *
 * Единственный источник для всего приложения — документация в PostgreSQL,
 * которую отдаёт сервис «Спроси Вики». Markdown-страниц, относительных ссылок
 * между ними и файлового дерева больше нет — вместе с ними нет и расхождения
 * между тем, как документация разложена, и тем, как она устроена по смыслу.
 */

export type DocEvidence = { relPath: string; fromLine: number; toLine: number };
export type DocClaim = { statement: string; evidence: DocEvidence[] };
export type DocConnection = { question: string; answer: string; evidence: DocEvidence[] };
export type DocNeighbour = { relPath: string; purpose: string };
export type DocNode = {
  name: string;
  /** Класс метода: `Bench` для `Bench.run`. */
  owner?: string;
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
  /** Класс метода: в категории два `run` иначе неразличимы. */
  owner?: string;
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
  nodeGraph?: NodeGraph;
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
 * Документация приходит из базы через сервис «Спроси Вики».
 *
 * Адрес относительный: dev-сервер Vite проксирует `/api` на сервис, поэтому
 * для браузера это тот же origin и CORS не нужен. Отдельный запрос, а не
 * импорт в бандл: документация весит 6–7 МБ, и тащить её в код незачем.
 * Сервис отдаёт поколение в ETag, так что неизменившаяся документация
 * повторно не скачивается.
 */
const DOCUMENTATION_URL = '/api/documentation';

let SOURCE_ROOT: string | undefined;

/** Формирует ссылку VS Code на исходник проекта и, если задана, строку. */
export function sourceUrl(relPath: string, line?: number): string | undefined {
  if (!SOURCE_ROOT) return undefined;

  const root = SOURCE_ROOT.replace(/[\\/]+$/, '');
  const fullPath = `${root}/${relPath}`.replace(/\\/g, '/');
  const encodedPath = encodeURI(fullPath).replace(/#/g, '%23').replace(/\?/g, '%3F');
  const vscodePath = encodedPath.startsWith('/') ? encodedPath : `/${encodedPath}`;

  return `vscode://file${vscodePath}${line ? `:${line}` : ''}`;
}

/**
 * Документация. Появляется после `loadDocumentation()`; до этого —
 * `undefined`, и интерфейс честно показывает «не создана».
 */
export let DOC: Documentation | undefined;

let loading: Promise<void> | undefined;
let refreshing: Promise<void> | undefined;
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Обновляет подписи и ссылки после публикации анализа по вопросу. */
export function useDocumentation(): Documentation | undefined {
  return useSyncExternalStore(
    subscribe,
    () => DOC,
    () => DOC,
  );
}

/**
 * Загружает документацию, объединяя одновременные запросы. После ответа
 * refresh подхватывает новое поколение; неудачный запрос можно повторить.
 *
 * Ошибка загрузки не пробрасывается: отсутствие представления — штатное
 * состояние проекта, который ещё не разбирали, а не сбой приложения.
 * Диалог остаётся доступным, пока генерация не опубликовала результат.
 */
export function loadDocumentation(refresh = false): Promise<void> {
  if (loading) {
    if (!refresh) return loading;
    // Запрос, начатый до публикации, может вернуть старое поколение.
    refreshing ??= loading
      .then(() => loadDocumentation(true))
      .finally(() => {
        refreshing = undefined;
      });
    return refreshing;
  }
  if (!refresh && DOC) return Promise.resolve();
  loading ??= (async () => {
    try {
      const response = await fetch(DOCUMENTATION_URL);
      if (!response.ok) return;

      const doc = (await response.json()) as Documentation;
      const sourceRoot = response.headers.get('X-Source-Root');
      if (sourceRoot) {
        try {
          SOURCE_ROOT = decodeURIComponent(sourceRoot);
        } catch {
          SOURCE_ROOT = sourceRoot;
        }
      }

      DOC = doc;
      for (const listener of listeners) listener();
    } catch {
      // Сервис или база недоступны: интерфейс остаётся в состоянии «не создана».
    }
  })().finally(() => {
    loading = undefined;
  });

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

/** Имя сущности для читателя: метод показывается с классом. */
export function nodeTitle(node: { name?: string; owner?: string }): string {
  const name = node.name ?? '';

  return node.owner && name ? `${node.owner}.${name}` : name;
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
