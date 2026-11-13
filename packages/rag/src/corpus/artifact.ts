import { readFile } from 'node:fs/promises';
import { join } from 'pathe';

/**
 * Артефакт генерации на диске.
 *
 * Ядро по-прежнему пишет `documentation.json` — для отладки и как исходник
 * для импорта в базу. Сервис его не читает: документация берётся из
 * PostgreSQL. Единственный читатель — команда `index`, которая публикует
 * уже готовый артефакт, не повторяя генерацию.
 */

export const REPRESENTATION_DIR = 'philosophy-represenation';
export const DOCUMENTATION_FILE = 'documentation.json';

/** JSON-текст артефакта или `undefined`, если генерация ещё не выполнялась. */
export async function readArtifact(projectDir: string): Promise<string | undefined> {
  try {
    return await readFile(join(projectDir, REPRESENTATION_DIR, DOCUMENTATION_FILE), 'utf8');
  } catch {
    return undefined;
  }
}
