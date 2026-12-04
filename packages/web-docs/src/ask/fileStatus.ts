import type { FileContent, FileStatus } from './api';

/**
 * Слова и знаки для состояний файла — одни на панель процесса и на план.
 *
 * Держать их в компонентах значило бы завести два словаря, которые разойдутся:
 * «частями» в одном месте и «фрагментами» в другом читаются как разные вещи.
 */

export const FILE_MARKS: Record<FileStatus, string> = {
  read: '✓',
  partial: '◧',
  edit: '✎',
  missing: '⚠',
  create: '＋',
};

export const FILE_LABELS: Record<FileStatus, string> = {
  read: 'прочитан полностью',
  partial: 'передан частями',
  edit: 'цель правки',
  missing: 'исходник недоступен',
  create: 'новый файл',
};

/**
 * Подпись для наведения: статус плюс подробность о содержимом.
 *
 * «Цель правки» и «передан частями» — не одно и то же, и файл может быть
 * обоими сразу. Подпись называет оба факта, чтобы подсказка не противоречила
 * знаку рядом. `chunks` — прочитан целиком, но несколькими запросами;
 * `partial` — показана только часть.
 */
export function fileLabel(status: FileStatus, content: FileContent): string {
  const base = FILE_LABELS[status];

  if (status === 'missing' || status === 'create') return base;
  if (content === 'chunks') return `${base}, прочитан по частям целиком`;
  if (content === 'partial') return `${base}, показана только часть исходника`;

  return base;
}

/**
 * Тон для оформления: подробность содержимого важнее роли.
 *
 * `chunks` — нормальная работа с крупным файлом, а `partial` — ограничение.
 * Если красить всё по `status`, две разные вещи получат один вид, и читатель
 * снова не отличит «прочитали по частям» от «показали кусок».
 */
export function toneOf(mark: { status: FileStatus; content: FileContent }): string {
  if (mark.content === 'chunks') return 'chunks';
  if (mark.content === 'partial') return 'partial';

  return mark.status;
}
