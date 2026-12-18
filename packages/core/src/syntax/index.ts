import type { FileNode } from '../types';
import type { SyntaxNode } from './node';
import { parseContent } from './parse';
import type { ParsedFile } from './types';

/**
 * SyntaxModel. Индекс разбора на один прогон.
 *
 * Один файл разбирается один раз. Прежде каждый потребитель — импорты, методы,
 * Анатом — открывал свой путь к тексту и делал свой проход; файл читался
 * повторно, а правила извлечения расходились. Здесь разбор принадлежит прогону:
 * его создают в orchestration, передают вниз и берут из него готовое.
 *
 * Ключ — `FileNode.id`: идентификатор стабилен в пределах прогона и не зависит
 * от того, каким путём файл назвали. Диск при этом не кэшируется: содержимое
 * передаёт вызывающий, и устаревших сниппетов не бывает.
 */

export type SyntaxIndex = {
  /** Разбор одного файла: повторный вызов возвращает тот же результат. */
  get(file: FileNode, content: string): ParsedFile;
  /** Сколько файлов разобрано и сколько из них с ошибками — для отчёта. */
  stats(): { parsed: number; failed: number; partial: number; unsupported: number };
};

export function createSyntaxIndex(
  inspect?: (root: SyntaxNode, file: ParsedFile, content: string) => void,
  cache: Map<string, ParsedFile> = new Map(),
): SyntaxIndex {
  return {
    get(file: FileNode, content: string): ParsedFile {
      const known = cache.get(file.id);
      if (known) return known;

      const parsed = parseContent({ relPath: file.relPath, ext: file.ext, content, inspect });
      cache.set(file.id, parsed);

      return parsed;
    },

    stats() {
      let failed = 0;
      let partial = 0;
      let unsupported = 0;

      for (const item of cache.values()) {
        if (item.status === 'failed') failed += 1;
        else if (item.status === 'partial') partial += 1;
        else if (item.status === 'unsupported') unsupported += 1;
      }

      return { parsed: cache.size, failed, partial, unsupported };
    },
  };
}
