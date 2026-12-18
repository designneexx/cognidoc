import type { CorpusPage, RawNode } from '../corpus/types';

/**
 * Преобразование корпуса в документы для `VectorStoreIndex`.
 *
 * Единица индекса — не файл исходника, а описание страницы: `toPages` уже
 * отобрал то, что имеет смысл искать, и здесь его правила не повторяются.
 * Описание читается моделями, а исходник — нет: поиск по коду без разбора
 * нашёл бы `import` в каждом файле и ничего о назначении.
 *
 * Сущности индексируются отдельными документами, потому что вопрос часто
 * адресован функции, а не файлу («где считается бюджет»), и её описание
 * лежит рядом с её строками, а не в назначении страницы.
 */

/** Поля метаданных, по которым фрагменты приводятся назад к странице. */
export type ChunkMetadata = {
  projectId: string;
  /** Идентификатор страницы корпуса. Он же путь исходника или `возможность: Имя`. */
  path: string;
  kind: CorpusPage['kind'];
  title: string;
  capabilities: string[];
  /** Есть только у сущностей: по ним фрагмент относится к странице-родителю. */
  name?: string;
  nodeKind?: string;
  nodeId?: string;
  relPath?: string;
  fromLine?: number;
  toLine?: number;
  tags?: string[];
  /** Для документа с текстом файла: `declared`. Виден по фрагменту. */
  pattern?: 'declared';
  /** Пути, которыми называют файл: `packages/core` и `packages/core/package.json`. */
  declared?: string[];
};

/** Что требуется от документа: текст, метаданные и адрес в корпусе. */
export type IndexedDocument = {
  /** Стабильный идентификатор: повторная синхронизация перезапишет ту же запись. */
  id: string;
  text: string;
  metadata: ChunkMetadata;
  /**
   * Служебные поля не должны попадать в текст эмбеддинга: путь и возможности
   * повторяются во всех фрагментах страницы и размывают сходство по смыслу.
   */
  excludedEmbedMetadataKeys: string[];
};

const EMBED_EXCLUDED = [
  'projectId',
  'path',
  'kind',
  'title',
  'capabilities',
  'name',
  'nodeKind',
  'nodeId',
  'relPath',
  'fromLine',
  'toLine',
  'tags',
  'pattern',
  'declared',
];

/** Имя сущности в индексе: метод обязан быть отличим от одноимённого в другом классе. */
function nodeName(node: RawNode): string {
  return node.owner ? `${node.owner}.${node.name}` : node.name;
}

/** Текст сущности: только имеющиеся поля, без выдуманных связей и доказательств. */
function nodeText(node: RawNode): string {
  return [
    `${nodeName(node)} — ${node.kind}`,
    node.label ? `Смысл: ${node.label}` : '',
    node.description,
    node.detail ?? '',
    (node.capabilities ?? []).length > 0
      ? `Возможности: ${(node.capabilities ?? []).join(', ')}`
      : '',
    (node.tags ?? []).length > 0 ? `Теги: ${(node.tags ?? []).join(', ')}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

/**
 * Файлы, чьё содержимое индексируется как текст.
 *
 * Вопрос «какой командой запустить генерацию» адресован не смыслу файла, а
 * строке в нём. Описание манифеста такую строку не сохраняет: оно называет
 * назначение и перечисляет роли, но не команды и не пути. Поэтому оба текста
 * индексируются рядом — проза для вопроса «зачем», сам файл для «чем».
 *
 * Только маленькие файлы: тот же `package.json` в чужом репозитории бывает
 * на сотни килобайт, и его текст вытеснил бы из выдачи всё остальное.
 */
const VERBATIM_LIMIT = 24_000;

/** Что индексируется как есть: объявления зависимостей и сборки, плюс схема типов. */
function isVerbatimDeclared(relPath: string): boolean {
  const name = relPath.split('/').pop() ?? '';
  if (name === 'package.json') return true;
  if (name.endsWith('.config.ts') || name.endsWith('.config.js') || name.endsWith('.config.mjs')) {
    return true;
  }

  return name === 'Dockerfile' || name === 'docker-compose.yml' || name === 'docker-compose.yaml';
}

/**
 * Объявленные пути: у страницы их два адреса.
 *
 * Платформа показывает путь от корня проекта, а люди и модели называют проект
 * его именем из манифеста — `@cognidoc/core` вместо `packages/core`. Для
 * поиска это разные вещи: вопрос «где живёт пакет core» не совпадает словами
 * с `packages/core`, но совпадает с `"name": "@cognidoc/core"`.
 */
function declaredPaths(relPath: string): string[] {
  return [...new Set([relPath, pathFromPackageDir(relPath)].filter(Boolean))] as string[];
}

/** `packages/core/package.json` → `packages/core`: каталог, который объявляет манифест. */
function pathFromPackageDir(relPath: string): string {
  const at = relPath.lastIndexOf('/');
  return at < 0 ? '' : relPath.slice(0, at);
}

/**
 * Текст объявленного файла как отдельный документ.
 *
 * `pattern` и `declared` — поля метаданных, а не текста: по ним вопрос о
 * команде находит документ, но они не искажают эмбеддинг прозы.
 */
function verbatimDocument(
  projectId: string,
  page: CorpusPage,
  index: number,
  text: string,
): IndexedDocument {
  return {
    id: `${projectId}:${page.path}#declared:${index}`,
    text,
    metadata: {
      projectId,
      path: page.path,
      kind: page.kind,
      title: `${page.title}: объявленный файл`,
      capabilities: page.capabilities,
      pattern: 'declared',
      declared: declaredPaths(page.path),
    },
    excludedEmbedMetadataKeys: EMBED_EXCLUDED,
  };
}

function pageDocument(projectId: string, page: CorpusPage): IndexedDocument {
  return {
    id: `${projectId}:${page.path}`,
    text: page.text,
    metadata: {
      projectId,
      path: page.path,
      kind: page.kind,
      title: page.title,
      capabilities: page.capabilities,
    },
    excludedEmbedMetadataKeys: EMBED_EXCLUDED,
  };
}

/**
 * Документ сущности.
 *
 * `path` остаётся путём страницы, а не файла объявления: имена-дубли живут в
 * разных файлах, и связывать фрагмент со страницей нужно по тому разбору, в
 * котором он пришёл. Настоящий адрес объявления едет отдельно в `relPath`.
 */
function nodeDocument(
  projectId: string,
  page: CorpusPage,
  node: RawNode,
  index: number,
): IndexedDocument {
  return {
    id: node.id
      ? `${projectId}:node:${node.id}`
      : `${projectId}:${page.path}#${node.relPath}:${node.owner ?? ''}:${node.name}:${index}`,
    text: nodeText(node),
    metadata: {
      projectId,
      path: page.path,
      kind: page.kind,
      title: `${nodeName(node)} — ${page.title}`,
      capabilities: [...new Set([...(node.capabilities ?? []), ...(page.capabilities ?? [])])],
      name: nodeName(node),
      nodeKind: node.kind,
      ...(node.id ? { nodeId: node.id } : {}),
      relPath: node.relPath,
      fromLine: node.fromLine,
      toLine: node.toLine,
      ...((node.tags ?? []).length > 0 ? { tags: node.tags ?? [] } : {}),
    },
    excludedEmbedMetadataKeys: EMBED_EXCLUDED,
  };
}

/**
 * Документы для индексации.
 *
 * Возможности и обзор идут как есть; у страниц дополнительно индексируются
 * сущности. Пустой текст не индексируется: эмбеддинг пустой строки одинаков
 * для всех таких записей и подтягивается на любой вопрос.
 */
export function toIndexedDocuments(projectId: string, pages: CorpusPage[]): IndexedDocument[] {
  const documents: IndexedDocument[] = [];

  for (const page of pages) {
    if (page.text.trim().length > 0) documents.push(pageDocument(projectId, page));

    (page.nodes ?? []).forEach((node, index) => {
      if (!node.description.trim()) return;

      documents.push(nodeDocument(projectId, page, node, index));
    });

    const declared = declaredText(page);
    if (declared) documents.push(verbatimDocument(projectId, page, documents.length, declared));
  }

  return documents;
}

/** Текст объявленного файла, если он есть и влезает; иначе `undefined`. */
function declaredText(page: CorpusPage): string | undefined {
  if (page.kind !== 'page' || !isVerbatimDeclared(page.path)) return undefined;

  const raw = page.raw?.trim();
  if (!raw || raw.length > VERBATIM_LIMIT) return undefined;

  return raw;
}
