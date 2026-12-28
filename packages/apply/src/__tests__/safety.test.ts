import { describe, expect, it } from 'vitest';
import { assertSafePackageName, resolveInside, UnsafePathError } from '../safety';

/**
 * Единственный слой между инструкцией из сети и файловой системой.
 * Здесь проверяется не «работает ли», а «не пропустит ли»: цена пропуска —
 * запись за пределы проекта по указанию модели.
 */

const ROOT = '/project';

describe('resolveInside', () => {
  it('пропускает обычный путь внутри проекта', () => {
    expect(resolveInside(ROOT, 'src/index.ts')).toBe('/project/src/index.ts');
  });

  it('не пускает за пределы проекта через ..', () => {
    expect(() => resolveInside(ROOT, '../secrets.txt')).toThrow(UnsafePathError);
    expect(() => resolveInside(ROOT, 'src/../../etc/passwd')).toThrow(UnsafePathError);
  });

  it('не принимает абсолютный путь', () => {
    expect(() => resolveInside(ROOT, '/etc/passwd')).toThrow(UnsafePathError);
  });

  it('не даёт трогать служебные каталоги', () => {
    expect(() => resolveInside(ROOT, '.git/config')).toThrow(UnsafePathError);
    expect(() => resolveInside(ROOT, 'node_modules/x/index.js')).toThrow(UnsafePathError);
  });

  it('не даёт переписать файлы с секретами и настройками реестра', () => {
    expect(() => resolveInside(ROOT, '.env')).toThrow(UnsafePathError);
    expect(() => resolveInside(ROOT, '.env.cognidoc')).toThrow(UnsafePathError);
    expect(() => resolveInside(ROOT, 'apps/site/.ENV.COGNIDOC')).toThrow(UnsafePathError);
    expect(() => resolveInside(ROOT, 'packages/core/.npmrc')).toThrow(UnsafePathError);
  });
});

describe('assertSafePackageName', () => {
  it('пропускает обычные имена', () => {
    expect(() => assertSafePackageName('zod')).not.toThrow();
    expect(() => assertSafePackageName('@scope/pkg')).not.toThrow();
    expect(() => assertSafePackageName('@scope/pkg@^1.2.3')).not.toThrow();
    expect(() => assertSafePackageName('typescript@next')).not.toThrow();
  });

  it('не принимает флаг вместо имени', () => {
    expect(() => assertSafePackageName('--save-dev')).toThrow(UnsafePathError);
  });

  it('не принимает подстановку оболочки и пути', () => {
    expect(() => assertSafePackageName('a; rm -rf /')).toThrow(UnsafePathError);
    expect(() => assertSafePackageName('../local-tarball')).toThrow(UnsafePathError);
  });

  it.each(['', 'npm@', 'a\nb', 'a%b', 'pkg"other', 'pkg@https://example.org'])(
    'отклоняет аргумент %j вне формата npm-имени',
    (name) => {
      expect(() => assertSafePackageName(name)).toThrow(UnsafePathError);
    },
  );
});
