import { describe, expect, it } from 'vitest';
import { needsSplit, splitSource } from '../planner/fragments';
import { demoteWholeWrites } from '../planner/merge';

/**
 * Нарезка крупного файла.
 *
 * Смысл нарезки — не показать весь файл, а никогда не показать его часть
 * молча. Отсюда проверки: границы частей в строках, перекрытие на швах
 * и отсутствие потерь — каждая строка исходника обязана попасть хотя бы
 * в одну часть.
 */

const file = (lines: number): string =>
  Array.from({ length: lines }, (_, index) => `line ${index + 1} ${'x'.repeat(20)}`).join('\n');

describe('нарезка на фрагменты', () => {
  it('короткий файл не режется', () => {
    expect(needsSplit('a\nb\nc', 10_000)).toBe(false);
    expect(splitSource('a\nb\nc', 10_000, 2)).toHaveLength(1);
  });

  it('длинный файл режется на части не больше лимита', () => {
    const parts = splitSource(file(400), 2_000, 5);

    expect(parts.length).toBeGreaterThan(1);
    for (const part of parts) expect(part.text.length).toBeLessThanOrEqual(2_100);
  });

  it('границы частей указаны строками и не теряют строк', () => {
    const parts = splitSource(file(200), 2_000, 5);
    const covered = new Set<number>();

    for (const part of parts) {
      for (let line = part.fromLine; line <= part.toLine; line++) covered.add(line);
    }

    expect(Math.min(...covered)).toBe(1);
    expect(Math.max(...covered)).toBe(200);
    expect(covered.size).toBe(200);
  });

  it('соседние части перекрываются на заданное число строк', () => {
    const parts = splitSource(file(200), 2_000, 5);
    const [first, second] = parts;

    expect(first?.overlapsAfter).toBe(true);
    expect(second?.overlapsBefore).toBe(true);
    // Вторая часть начинается раньше конца первой — это и есть шов.
    expect(second?.fromLine).toBeLessThanOrEqual((first?.toLine ?? 0) - 4);
  });

  it('первая и последняя части помечены как края', () => {
    const parts = splitSource(file(200), 2_000, 5);

    expect(parts[0]?.overlapsBefore).toBe(false);
    expect(parts.at(-1)?.overlapsAfter).toBe(false);
  });

  it('единственная длинная строка не зацикливает нарезку', () => {
    const huge = `const a = "${'y'.repeat(9_000)}";\nconst b = 1;`;
    const parts = splitSource(huge, 2_000, 2);

    expect(parts.length).toBeGreaterThan(0);
    expect(parts.at(-1)?.toLine).toBe(2);
  });
});

describe('понижение полной записи из части файла', () => {
  it('запись из первой части тоже не применяется: конца файла не видно', () => {
    const result = demoteWholeWrites(
      [{ op: 'write', path: 'a.ts', content: 'x' }],
      { index: 0, fromLine: 1 },
      'a.ts',
    );

    expect(result.operations).toEqual([]);
    expect(result.notes[0]).toContain('конец');
  });

  it('запись из второй части не применяется и объясняет почему', () => {
    const result = demoteWholeWrites(
      [{ op: 'write', path: 'big.ts', content: 'середина файла' }],
      { index: 1, fromLine: 400 },
      'big.ts',
    );

    expect(result.operations).toEqual([]);
    expect(result.notes[0]).toContain('big.ts');
    expect(result.notes[0]).toContain('400');
  });

  it('запись другого файла из того же ответа сохраняется', () => {
    const result = demoteWholeWrites(
      [{ op: 'write', path: 'other.ts', content: 'x' }],
      { index: 1, fromLine: 400 },
      'big.ts',
    );

    expect(result.operations).toHaveLength(1);
    expect(result.notes).toEqual([]);
  });

  it('правка участком из любой части сохраняется', () => {
    const result = demoteWholeWrites(
      [{ op: 'patch', path: 'big.ts', find: 'a', replace: 'b' }],
      { index: 3, fromLine: 900 },
      'big.ts',
    );

    expect(result.operations).toHaveLength(1);
  });
});
