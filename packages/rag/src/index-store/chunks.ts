import { createHash } from 'node:crypto';
import { Document, MetadataMode, SentenceSplitter } from 'llamaindex';
import type { BaseEmbedding } from 'llamaindex';
import type { IndexedDocument } from './documents';

/**
 * Разбиение документа на фрагменты и их встраивание.
 *
 * Разбиение идёт через `SentenceSplitter` установленной версии: свой резатель
 * по символам разрезал бы объявления и строки кода пополам, а смысл фрагмента
 * терялся бы ровно там, где он нужен. Каждый фрагмент сохраняет метаданные
 * документа — по ним результат поиска приводится назад к странице корпуса.
 *
 * Текст фрагмента берётся в режиме `NONE`: метаданные уже лежат отдельными
 * полями и попадают в базу собственной колонкой. Подмешивать их в текст
 * эмбеддинга значило бы повторять путь и название в каждом фрагменте и
 * размывать сходство по смыслу.
 */

/** Размер в токенах: 512 хватает на абзац описания вокруг одной сущности. */
export type SplitOptions = { chunkSize: number; chunkOverlap: number };

export type SplitChunk = { text: string; metadata: IndexedDocument['metadata'] };

export function splitDocument(document: IndexedDocument, options: SplitOptions): SplitChunk[] {
  const node = new Document({
    id_: document.id,
    text: document.text,
    metadata: { ...document.metadata },
    excludedEmbedMetadataKeys: document.excludedEmbedMetadataKeys,
    excludedLlmMetadataKeys: document.excludedEmbedMetadataKeys,
  });

  const splitter = new SentenceSplitter({
    chunkSize: options.chunkSize,
    chunkOverlap: options.chunkOverlap,
  });

  return splitter.getNodesFromDocuments([node]).map((chunk) => ({
    text: chunk.getContent(MetadataMode.NONE),
    metadata: chunk.metadata as IndexedDocument['metadata'],
  }));
}

/**
 * Узлы с готовыми векторами: то, что принимает `PGVectorStore.add`.
 *
 * Встраивание пачками, а не по одному запросу: на корпусе из тысяч фрагментов
 * последовательные вызовы дают минуты ожидания при синхронизации. Вектор
 * считается здесь, а не адаптером, потому что адаптер при добавлении только
 * вызывает `getEmbedding()` у узла.
 */
/**
 * Детерминированный UUID фрагмента.
 *
 * Колонка `id` в таблице адаптера — `uuid`, и строковый идентификатор вида
 * `путь#0` туда не влезает: база отвечает `invalid input syntax for type uuid`.
 * При этом идентификатор обязан быть стабильным между прогонами, иначе
 * `ON CONFLICT (id)` не сработает и повторная запись поколения удвоит строки.
 *
 * Отсюда UUID v5-подобного вида: SHA-256 от адреса фрагмента, усечённый до
 * 16 байт с проставленными версией и variant. Это не RFC-4122 v5 (там SHA-1),
 * но формат поля тот же, и уникальность от этого не страдает.
 */
export function chunkId(address: string): string {
  const bytes = createHash('sha256').update(address).digest().subarray(0, 16);

  // Версия 5 в старшем полубайте седьмого байта, вариант RFC в старшем бите девятого.
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;

  const hex = bytes.toString('hex');

  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20, 32),
  ].join('-');
}

export async function embeddedNodes(
  documents: IndexedDocument[],
  embedding: BaseEmbedding,
  options: SplitOptions,
): Promise<Document[]> {
  const chunks = documents.flatMap((document) =>
    splitDocument(document, options).map((chunk, index) => ({ ...chunk, index, id: document.id })),
  );
  if (chunks.length === 0) return [];

  const vectors = await embedding.getTextEmbeddingsBatch(chunks.map((chunk) => chunk.text));

  return chunks.map(
    (chunk, position) =>
      new Document({
        // Идентификатор фрагмента — UUID от адреса документа и номера фрагмента.
        // Повторная запись того же поколения перезапишет ту же строку.
        id_: chunkId(`${chunk.id}#${chunk.index}`),
        text: chunk.text,
        metadata: { ...chunk.metadata },
        excludedEmbedMetadataKeys: Object.keys(chunk.metadata),
        excludedLlmMetadataKeys: Object.keys(chunk.metadata),
        embedding: vectors[position] ?? [],
      }),
  );
}
