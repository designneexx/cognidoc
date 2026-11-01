import { isAbsolute, join, normalize, relative } from 'pathe';

/**
 * Единственная преграда между инструкцией от модели и файловой системой.
 *
 * Проверяется здесь не содержимое правки — о нём судить может только человек, —
 * а то, куда она целится. Инструкция приходит из сети и написана моделью;
 * `../../.ssh/id_rsa` в поле path выглядит ровно так же, как `src/index.ts`,
 * и отличить их должен код, а не внимательность читающего.
 */

/** Каталоги и файлы, куда не пишем никогда, даже если попросили прямо. */
const FORBIDDEN_SEGMENTS = ['.git', 'node_modules', '.yalc'];
const FORBIDDEN_NAMES = ['.env', '.env.local', '.npmrc', 'yalc.lock'];

export class UnsafePathError extends Error {}

function segmentsOf(relPath: string): string[] {
  return normalize(relPath).split('/').filter(Boolean);
}

/** Путь внутри проекта или исключение. Ничего не создаёт и не читает. */
export function resolveInside(projectDir: string, relPath: string): string {
  if (isAbsolute(relPath)) {
    throw new UnsafePathError(`абсолютный путь запрещён: ${relPath}`);
  }

  const segments = segmentsOf(relPath);

  if (segments.includes('..')) {
    throw new UnsafePathError(`выход за пределы проекта запрещён: ${relPath}`);
  }
  if (segments.some((segment) => FORBIDDEN_SEGMENTS.includes(segment))) {
    throw new UnsafePathError(`служебный каталог изменять нельзя: ${relPath}`);
  }
  if (FORBIDDEN_NAMES.includes(segments.at(-1) ?? '')) {
    throw new UnsafePathError(`этот файл изменять нельзя: ${relPath}`);
  }

  const absolute = join(projectDir, segments.join('/'));
  const back = relative(projectDir, absolute);

  // Последняя проверка на случай, если нормализация выше что-то пропустила.
  if (back.startsWith('..') || isAbsolute(back)) {
    throw new UnsafePathError(`путь ведёт за пределы проекта: ${relPath}`);
  }

  return absolute;
}

/**
 * Имя пакета для npm: без флагов, путей и подстановок оболочки.
 *
 * Косая черта разрешена ровно одна и только после @: это scoped-пакет.
 * Всё остальное с чертой — попытка подсунуть путь вместо имени, а npm
 * послушно поставит пакет из локального каталога.
 */
export function assertSafePackageName(name: string): void {
  const forbidden = ['..', '\\', ';', '&', '|', '$', '`', '<', '>', ' '];

  if (name.startsWith('-')) {
    throw new UnsafePathError(`имя пакета не может начинаться с дефиса: ${name}`);
  }
  if (forbidden.some((token) => name.includes(token))) {
    throw new UnsafePathError(`недопустимое имя пакета: ${name}`);
  }

  const slashes = name.split('/').length - 1;
  const scoped = name.startsWith('@') && slashes === 1;

  if (slashes > 0 && !scoped) {
    throw new UnsafePathError(`путь вместо имени пакета: ${name}`);
  }
}
