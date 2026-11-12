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
  relPath?: string;
  fromLine?: number;
  toLine?: number;
  tags?: string[];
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
  'relPath',
  'fromLine',
  'toLine',
  'tags',
];

/** Текст сущности: только имеющиеся поля, без выдуманных связей и доказательств. */
function nodeText(node: RawNode): string {
  return [
    `${node.name} — ${node.kind}`,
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
    id: `${projectId}:${page.path}#${node.relPath}:${node.name}:${index}`,
    text: nodeText(node),
    metadata: {
      projectId,
      path: page.path,
      kind: page.kind,
      title: `${node.name} — ${page.title}`,
      capabilities: [...new Set([...(node.capabilities ?? []), ...(page.capabilities ?? [])])],
      name: node.name,
      nodeKind: node.kind,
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
  }

  return documents;
}
