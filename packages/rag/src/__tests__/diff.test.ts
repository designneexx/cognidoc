import { describe, expect, it } from 'vitest';
import { diffOf, languageOf } from '../planner/diff';

/**
 * Diff проверяется на том, ради чего он существует: показать правку, а не
 * файл. Читатель просил поправить одну функцию — и должен увидеть её, а не
 * шестьсот строк вокруг.
 */

const OLD = ['function a() {', '  return 1;', '}', '', 'function b() {', '  return 2;', '}'].join(
  '\n',
);

describe('diff правки', () => {
  it('показывает только изменённый участок, а не файл целиком', () => {
    const next = OLD.replace('  return 2;', '  return 3;');
    const diff = diffOf('src/a.ts', OLD, next);

    expect(diff.hunks).toHaveLength(1);

    const shown = diff.hunks[0]!.lines.length;
    const total = OLD.split('\n').length;

    // Правка в конце файла, и контекст в две строки не дотягивается до начала:
    // показано меньше, чем есть, — в этом и смысл.
    expect(shown).toBeLessThan(total);
    expect(diff.hunks[0]!.lines.map((line) => line.text.trim())).toContain('return 3;');
  });

  it('отмечает добавленные и удалённые строки', () => {
    const diff = diffOf('src/a.ts', OLD, OLD.replace('  return 2;', '  return 3;'));
    const lines = diff.hunks[0]!.lines;

    expect(lines.some((line) => line.kind === 'added' && line.text.includes('return 3'))).toBe(
      true,
    );
    expect(lines.some((line) => line.kind === 'removed' && line.text.includes('return 2'))).toBe(
      true,
    );
    expect(diff.addedLines).toBe(1);
    expect(diff.removedLines).toBe(1);
  });

  it('ставит номера строк с обеих сторон', () => {
    const diff = diffOf('src/a.ts', OLD, OLD.replace('  return 2;', '  return 3;'));
    const added = diff.hunks[0]!.lines.find((line) => line.kind === 'added');
    const removed = diff.hunks[0]!.lines.find((line) => line.kind === 'removed');

    expect(added?.newLine).toBe(6);
    expect(removed?.oldLine).toBe(6);
    expect(added?.oldLine).toBeUndefined();
  });

  it('новый файл отдаёт целиком: сравнивать его не с чем', () => {
    const diff = diffOf('src/new.ts', '', 'export const a = 1;');

    expect(diff.added).toBe(true);
    expect(diff.content).toBe('export const a = 1;');
    expect(diff.hunks).toEqual([]);
  });

  it('не находит изменений, если текст тот же', () => {
    const diff = diffOf('src/a.ts', OLD, OLD);

    expect(diff.hunks).toEqual([]);
    expect(diff.addedLines).toBe(0);
    expect(diff.removedLines).toBe(0);
  });

  it('определяет язык по расширению', () => {
    expect(languageOf('src/a.ts')).toBe('tsx');
    expect(languageOf('src/a.py')).toBe('python');
    expect(languageOf('package.json')).toBe('json');
    expect(languageOf('src/styles.css')).toBe('css');
  });
});
