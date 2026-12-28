import { existsSync } from 'node:fs';
import { dirname, join } from 'pathe';
import { REPRESENTATION_DIR } from './corpus/artifact';

/**
 * Корень проекта ищется вверх по дереву, а не берётся из cwd.
 *
 * Причина практическая: `npm run ... --workspace` запускает скрипт с cwd внутри
 * пакета, и опора на cwd даёт пустой корпус и ненайденный .env — причём молча,
 * потому что «ноль страниц» выглядит как «документация не сгенерирована».
 */

const MARKERS = [REPRESENTATION_DIR, '.env.cognidoc', '.env', 'package-lock.json'];

function isRoot(dir: string): boolean {
  return MARKERS.some((marker) => existsSync(join(dir, marker)));
}

export function findProjectRoot(start: string = process.cwd()): string {
  let current = start;

  while (true) {
    if (isRoot(current)) return current;

    const parent = dirname(current);
    if (parent === current) return start;

    current = parent;
  }
}
