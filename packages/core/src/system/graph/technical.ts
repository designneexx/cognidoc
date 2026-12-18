export const TEST_CATEGORY = 'Тесты';
export const BUILD_CATEGORY = 'Конфигурация и сборка';

/**
 * Служебные группы, которые может получить отдельная сущность.
 *
 * Отдельный список нужен классификатору: он отличает служебное отнесение
 * от продуктовой возможности по имени, а не по догадке. Имя, которого нет
 * ни здесь, ни в словаре возможностей, не должно существовать вовсе.
 */
export const TECHNICAL_CATEGORIES: readonly string[] = [TEST_CATEGORY, BUILD_CATEGORY];

export function isTechnicalCategory(name: string): boolean {
  return TECHNICAL_CATEGORIES.includes(name);
}

const TEST_MARKERS = ['__tests__', '.test.', '.spec.', '/tests/'];
const BUILD_MARKERS = [
  'esbuild.config',
  'vite.config',
  'eslint.config',
  'tsconfig',
  'package.json',
  'package-lock.json',
  'lerna.json',
  '.prettierrc',
  '.gitignore',
  '.npmrc',
  'yalc.lock',
];

function matches(relPath: string, markers: string[]): boolean {
  const normalized = relPath.split('\\').join('/');

  return markers.some((marker) => normalized.includes(marker));
}

/** Куда относится часть по своему пути. `undefined` — решает Классификатор. */
export function technicalCategoryOf(relPaths: string[]): string | undefined {
  if (relPaths.some((relPath) => matches(relPath, TEST_MARKERS))) return TEST_CATEGORY;
  if (relPaths.some((relPath) => matches(relPath, BUILD_MARKERS))) return BUILD_CATEGORY;

  return undefined;
}
