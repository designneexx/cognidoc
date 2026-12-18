import { describe, expect, it } from 'vitest';
import { BUILD_CATEGORY, TEST_CATEGORY, technicalCategoryOf } from '../system/graph/technical';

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
