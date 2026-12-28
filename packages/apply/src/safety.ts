import { lstat } from 'node:fs/promises';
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
const FORBIDDEN_NAMES = ['.env', '.env.local', '.env.cognidoc', '.npmrc', 'yalc.lock'];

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
  if (!segments.length || segments.includes('.') || segments.some((s) => s.includes(':'))) {
    throw new UnsafePathError(`нужен путь к файлу внутри проекта: ${relPath}`);
  }

  if (segments.includes('..')) {
    throw new UnsafePathError(`выход за пределы проекта запрещён: ${relPath}`);
  }
  if (segments.some((segment) => FORBIDDEN_SEGMENTS.includes(segment.toLowerCase()))) {
    throw new UnsafePathError(`служебный каталог изменять нельзя: ${relPath}`);
  }
  if (FORBIDDEN_NAMES.includes(segments.at(-1)?.toLowerCase() ?? '')) {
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

/** Проверяем и ещё не существующие файлы, у которых ссылка может оказаться выше. */
export async function assertNoLinks(projectDir: string, absolute: string): Promise<void> {
  const back = relative(projectDir, absolute);
  if (!back || back === '..' || back.startsWith('../') || isAbsolute(back)) {
    throw new UnsafePathError(`нужен путь к файлу внутри проекта: ${absolute}`);
  }
  let path = projectDir;
  for (const part of back.split('/')) {
    path = join(path, part);
    try {
      const stat = await lstat(path);
      if (stat.isSymbolicLink() || (stat.isFile() && stat.nlink > 1)) {
        throw new UnsafePathError(`нельзя изменять файл по ссылке: ${path}`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
  }
}

/**
 * Имя пакета для npm: без флагов, путей и подстановок оболочки.
 *
 * Косая черта разрешена ровно одна и только после @: это scoped-пакет.
 * Всё остальное с чертой — попытка подсунуть путь вместо имени, а npm
 * послушно поставит пакет из локального каталога.
 */
export function assertSafePackageName(name: string): void {
  const spec =
    /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*(?:@[~^]?[a-z0-9][a-z0-9.+_-]*)?$/i;
  if (!spec.test(name) || name.includes('..')) {
    throw new UnsafePathError(`недопустимое имя пакета: ${name}`);
  }
}
