import { createHash } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';
import type { PublicationProgress } from '@cognidoc/contracts';
import { Document, SentenceSplitter } from 'llamaindex';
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

type Chunk = Pick<IndexedDocument, 'text' | 'metadata' | 'id' | 'excludedEmbedMetadataKeys'>;

/** До первого запроса считаем фрагменты. В памяти остаются тексты без векторов. */
export async function splitDocuments(
  documents: IndexedDocument[],
  options: SplitOptions,
  progress?: PublicationProgress,
): Promise<Chunk[]> {
  const splitter = new SentenceSplitter(options);
  const chunks: Chunk[] = [];
  const total = documents.length;
  progress?.({
    stage: 'split',
    done: 0,
    total,
    message: 'Разбиваю страницы и карточки на фрагменты.',
  });
  let lastYield = Date.now();
  for (const [index, document] of documents.entries()) {
    // Вектор строится по тексту без метаданных. Промежуточные Document и их граф не нужны.
    const texts = splitter.splitText(document.text.trim());
    for (const [position, text] of texts.entries()) {
      chunks.push({
        id: document.id + '#' + position,
        text,
        metadata: document.metadata,
        excludedEmbedMetadataKeys: document.excludedEmbedMetadataKeys,
      });
    }
    progress?.({
      stage: 'split',
      done: index + 1,
      total,
      message: `Подготовлено фрагментов — ${chunks.length}.`,
    });
    // Длинный синхронный цикл без уступки блокирует сокет БД, таймеры и вывод.
    if (Date.now() - lastYield >= 100) {
      await setImmediate();
      lastYield = Date.now();
    }
  }
  return chunks;
}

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

/** Запрашиваем и передаём в хранилище одну порцию, дожидаясь подтверждения записи. */
export async function writeEmbeddings(
  chunks: Chunk[],
  embedding: BaseEmbedding,
  generation: string,
  write: (nodes: Document[]) => Promise<void>,
  progress?: PublicationProgress,
): Promise<void> {
  const total = chunks.length;
  const size = Math.max(1, Math.min(64, Math.floor(embedding.embedBatchSize || 64)));
  for (let done = 0; done < total; done += size) {
    const batch = chunks.slice(done, done + size);
    progress?.({
      stage: 'vectors',
      done,
      total,
      message: `Запрашиваю векторы для фрагментов ${done + 1}–${done + batch.length}.`,
    });
    const vectors = await embedding.getTextEmbeddingsBatch(batch.map((c) => c.text));
    if (vectors.length !== batch.length || vectors.some((v) => !v?.length))
      throw new Error('Модель вернула неполную порцию эмбеддингов.');
    const nodes = batch.map(
      (chunk, i) =>
        new Document({
          // Таблица имеет общий PRIMARY KEY. До COMMIT старые векторы должны оставаться на месте.
          id_: chunkId(JSON.stringify([generation, chunk.id])),
          text: chunk.text,
          metadata: { ...chunk.metadata },
          excludedEmbedMetadataKeys: chunk.excludedEmbedMetadataKeys,
          excludedLlmMetadataKeys: chunk.excludedEmbedMetadataKeys,
          embedding: vectors[i],
        }),
    );
    progress?.({
      stage: 'vectors',
      done,
      total,
      message: 'Сохраняю порцию векторов в PostgreSQL.',
    });
    await write(nodes);
    const path = batch[batch.length - 1]!.metadata.path.replace(/\p{C}/gu, '').trim();
    const source = path.length > 64 ? '…' + path.slice(-63) : path;
    progress?.({
      stage: 'vectors',
      done: done + batch.length,
      total,
      message: `Записаны векторы ${done + 1}–${done + batch.length}, последний для «${source}».`,
    });
  }
}
