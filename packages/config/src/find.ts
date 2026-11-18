import { existsSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

/**
 * Поиск файла конфигурации.
 *
 * Имена перебираются в фиксированном порядке, и порядок не косметика:
 * если рядом лежат `cognidoc.config.ts` и `cognidoc.config.js`, победить
 * должен `.ts` — это источник, а `.js` рядом с ним почти всегда его сборка.
 *
 * Поиск идёт вверх по дереву, а не только в корне: `npm run ... --workspace`
 * запускает скрипт с cwd внутри пакета, и опора на текущий каталог молча
 * оставила бы конфиг ненайденным.
 */

export const CONFIG_BASENAMES = [
  'cognidoc.config.ts',
  'cognidoc.config.mts',
  'cognidoc.config.cts',
  'cognidoc.config.js',
  'cognidoc.config.mjs',
  'cognidoc.config.cjs',
];

/** Расширения, которые Node импортирует сам; остальные проходят через esbuild. */
export const NATIVE_EXTENSIONS = new Set(['.js', '.mjs', '.cjs']);

export function configIn(dir: string): string | undefined {
  for (const name of CONFIG_BASENAMES) {
    const candidate = join(dir, name);

    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }

  return undefined;
}

/**
 * Конфиг для явно указанного каталога или ближайший вверх по дереву.
 *
 * `undefined` — конфига нет вовсе, и это не ошибка: проект может жить
 * на одних переменных окружения, как жил до появления конфига.
 */
export function findConfigFile(start: string = process.cwd()): string | undefined {
  let current = resolve(start);

  while (true) {
    const found = configIn(current);
    if (found) return found;

    const parent = dirname(current);
    if (parent === current) return undefined;

    current = parent;
  }
}

/** Проверка явного `--config`: ошибиться в пути легко, и лучше сказать сразу. */
export function assertConfigFile(path: string): string {
  const resolved = resolve(path);

  if (!existsSync(resolved)) throw new Error(`Файл конфигурации не найден: ${resolved}`);
  if (!statSync(resolved).isFile()) throw new Error(`Не файл конфигурации: ${resolved}`);

  return resolved;
}
