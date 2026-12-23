import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { classifyChanges } from '../gitReview';

describe('пересечение плана и Git', () => {
  const repo = resolve('example');
  const root = join(repo, 'src');
  const check = (status: string, target = 'a file.ts') =>
    classifyChanges(repo, root, [target], status);

  it('учитывает корень репозитория и сохраняет пробелы в пути', () => {
    expect(check('')).toBeUndefined();
    expect(check(' M other/a file.ts\0')).toMatchObject({
      level: 'warning',
      files: ['other/a file.ts'],
    });
    expect(check(' M src/a file.ts\0', './a file.ts')).toMatchObject({ level: 'danger' });
  });

  it.each([' M', 'M ', 'MM', 'A ', '??', ' D', 'UU'])('отмечает состояние %s', (code) => {
    expect(check(code + ' src/a file.ts\0')).toMatchObject({
      level: 'danger',
      files: ['a file.ts'],
    });
  });

  it('проверяет оба имени при переименовании и не теряет следующий файл', () => {
    const status = 'R  src/new.ts\0src/a file.ts\0?? src/next.ts\0';
    for (const target of ['a file.ts', 'new.ts', 'next.ts'])
      expect(check(status, target)?.level).toBe('danger');
  });
});
