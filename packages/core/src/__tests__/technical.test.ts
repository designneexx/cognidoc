import { describe, expect, it } from 'vitest';
import {
  BUILD_CATEGORY,
  splitTechnical,
  TEST_CATEGORY,
  technicalCategoryOf,
} from '../system/graph/technical';

/**
 * Отсев частей без функциональной роли — главный предохранитель против
 * ложных отнесений. Проверяется именно он: пока тесты и конфиги попадают
 * Классификатору, тот обязан приписать их какой-нибудь роли системы,
 * и в «Ролях авторов» снова окажется .gitignore.
 */

describe('technicalCategoryOf', () => {
  it('узнаёт тесты по пути', () => {
    expect(technicalCategoryOf(['packages/core/src/__tests__/critic.test.ts'])).toBe(TEST_CATEGORY);
    expect(technicalCategoryOf(['src/foo.spec.ts'])).toBe(TEST_CATEGORY);
  });

  it('узнаёт конфигурацию и dotfiles', () => {
    expect(technicalCategoryOf(['.gitignore'])).toBe(BUILD_CATEGORY);
    expect(technicalCategoryOf(['packages/core/esbuild.config.mjs'])).toBe(BUILD_CATEGORY);
    expect(technicalCategoryOf(['tsconfig.json'])).toBe(BUILD_CATEGORY);
  });

  it('не трогает обычный код', () => {
    expect(technicalCategoryOf(['packages/core/src/authors/engineer.ts'])).toBeUndefined();
  });
});

describe('splitTechnical', () => {
  const items = [
    { componentId: 'c1', relPaths: ['packages/core/src/authors/engineer.ts'] },
    { componentId: 'c2', relPaths: ['packages/core/src/__tests__/critic.test.ts'] },
    { componentId: 'c3', relPaths: ['.gitignore'] },
  ];

  it('до Классификатора доходит только функциональный код', () => {
    expect(splitTechnical(items).functional.map((item) => item.componentId)).toEqual(['c1']);
  });

  it('технические части получают свои категории без участия модели', () => {
    const groups = splitTechnical(items).groups;

    expect(groups.map((group) => group.name).sort()).toEqual(
      [BUILD_CATEGORY, TEST_CATEGORY].sort(),
    );
    expect(groups.find((group) => group.name === TEST_CATEGORY)?.componentIds).toEqual(['c2']);
  });

  it('не создаёт пустых категорий, когда технических частей нет', () => {
    expect(splitTechnical([items[0]!]).groups).toEqual([]);
  });
});
