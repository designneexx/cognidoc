import { readFile } from 'node:fs/promises';
import { assertNoLinks, resolveInside } from '@cognidoc/apply';

/**
 * Кусочки кода по адресам, которые уже знает документация.
 *
 * Зачем это вообще нужно. Документация описывает сущность словами и отдаёт
 * сигнатуру, но «как это работает» из описания не видно, и модель идёт
 * читать файл целиком — 1.5 тыс. токенов на медианный файл, до 14 тыс. на
 * крупный. Между тем нужен один участок в двадцать строк. Сниппет закрывает
 * именно эту разницу: адреса строк уже посчитаны генератором, читать больше
 * нечего.
 *
 * Кэш по пути обязателен. У одной страницы бывает два десятка связей, и без
 * кэша каждый сниппет читал бы файл заново — та же ошибка, из-за которой
 * в rag одна страница стоила 355 чтений.
 */

export type SnippetReader = {
  /** Участок кода по номерам строк, 1-based включительно. */
  read(relPath: string, fromLine: number, toLine: number, maxLines?: number): Promise<string>;
};

const DEFAULT_MAX_LINES = 40;

/** Файл крупнее этого не читаем вовсе: сгенерированные артефакты и дампы. */
const MAX_FILE_BYTES = 1_000_000;

export function createSnippetReader(projectDir: string): SnippetReader {
  const cache = new Map<string, string[] | null>();

  async function lines(relPath: string): Promise<string[] | null> {
    const cached = cache.get(relPath);
    if (cached !== undefined) return cached;

    let value: string[] | null;

    try {
      const path = resolveInside(projectDir, relPath);
      await assertNoLinks(projectDir, path);
      const text = await readFile(path, 'utf8');

      value = text.length > MAX_FILE_BYTES ? null : text.split(/\r?\n/);
    } catch {
      // Файл мог быть удалён или переименован после генерации документации.
      // Это не ошибка инструмента: адрес устарел, и об этом честно скажем.
      value = null;
    }

    cache.set(relPath, value);

    return value;
  }

  return {
    async read(relPath, fromLine, toLine, maxLines = DEFAULT_MAX_LINES): Promise<string> {
      const all = await lines(relPath);
      if (!all) return '';

      const start = Math.max(0, fromLine - 1);
      const end = Math.min(all.length, toLine);
      const slice = all.slice(start, end);

      if (slice.length === 0) return '';

      /**
       * Длинное объявление режется: тело функции на две сотни строк отвечает
       * на вопрос хуже, чем её начало, и стоит при этом как чтение файла.
       * Обрезка помечается — модель должна знать, что видит не всё.
       */
      if (slice.length > maxLines) {
        return `${slice.slice(0, maxLines).join('\n')}\n…[ещё ${slice.length - maxLines} строк]`;
      }

      return slice.join('\n');
    },
  };
}
