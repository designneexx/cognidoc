import type { Group } from '../../types';

/**
 * SystemModel. Части без функциональной роли — по пути, а не по суждению.
 *
 * Тест, конфиг сборки и dotfile не относятся ни к какой возможности продукта:
 * они обслуживают разработку. Классификатору их показывать нельзя — получив
 * элемент, которому нет места среди ролей системы, модель не оставляет его
 * в покое, а приписывает ближайшей открытой группе. Так `.gitignore` и
 * `*.test.ts` оказываются в «Ролях авторов»: это не фантазия модели, а
 * следствие требования разложить всё без остатка.
 *
 * Здесь это решается кодом, потому что решается точно: роль такого файла
 * видна из его пути, и гадать не о чем.
 */

export type ClassifiableItem = { componentId: string; relPaths: string[] };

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

export type TechnicalSplit<T extends ClassifiableItem> = {
  /** То, что уходит Классификатору. */
  functional: T[];
  /** Готовые группы, собранные кодом. Пустые не создаются. */
  groups: Group[];
};

export function splitTechnical<T extends ClassifiableItem>(items: T[]): TechnicalSplit<T> {
  const functional: T[] = [];
  const byCategory = new Map<string, string[]>();

  for (const item of items) {
    const category = technicalCategoryOf(item.relPaths);

    if (!category) {
      functional.push(item);
      continue;
    }

    byCategory.set(category, [...(byCategory.get(category) ?? []), item.componentId]);
  }

  const rationale: Record<string, string> = {
    [TEST_CATEGORY]: 'Проверяют поведение остальных частей, сами возможностей не добавляют',
    [BUILD_CATEGORY]: 'Обслуживают сборку, запуск и настройку, а не работу продукта',
  };

  const groups: Group[] = [...byCategory].map(([name, componentIds]) => ({
    name,
    rationale: rationale[name] ?? '',
    componentIds,
  }));

  return { functional, groups };
}
