import { describe, expect, it } from 'vitest';
import type { Operation } from '@cognidoc/apply';
import { demoteWholeWrites } from '../planner/merge';
import { renderChunkedNote } from '../planner/render';

/**
 * Планирование по частям крупного файла.
 *
 * Правило одно: запись самого нарезанного файла не применяется, потому что
 * модель видела только кусок. Но ответ на часть CSS может содержать запись
 * совсем другого файла — нового компонента. Раньше она отбрасывалась вместе
 * со всеми, и созданный компонент исчезал с сообщением про чужие строки.
 */

function write(path: string): Operation {
  return { op: 'write', path, content: 'x' };
}

function patch(path: string): Operation {
  return { op: 'patch', path, find: 'a', replace: 'b' };
}

const TARGET = 'packages/web-docs/src/styles.css';

describe('запись файла, показанного частями', () => {
  it('отбрасывает полную запись второй части с причиной про начало', () => {
    const result = demoteWholeWrites([write(TARGET)], { index: 1, fromLine: 600 }, TARGET);

    expect(result.operations).toEqual([]);
    expect(result.notes[0]).toContain('часть 2');
    expect(result.notes[0]).toContain('удалила бы его начало');
  });

  it('отбрасывает запись первой части: конец файла не виден', () => {
    const result = demoteWholeWrites([write(TARGET)], { index: 0, fromLine: 1 }, TARGET);

    expect(result.operations).toEqual([]);
    expect(result.notes[0]).toContain('удалила бы его конец');
  });

  it('оставляет запись другого файла из того же ответа', () => {
    const component = 'packages/web-docs/src/components/CustomSelect.tsx';
    const result = demoteWholeWrites(
      [write(TARGET), write(component)],
      { index: 1, fromLine: 600 },
      TARGET,
    );
    const kept = result.operations.flatMap((operation) =>
      operation.op === 'install' ? [] : [operation.path],
    );

    expect(kept).toEqual([component]);
    expect(result.notes.join(' ')).not.toContain('CustomSelect');
  });

  it('оставляет правку участком: она применима к видимому куску', () => {
    const result = demoteWholeWrites([patch(TARGET)], { index: 1, fromLine: 600 }, TARGET);

    expect(result.operations).toHaveLength(1);
  });

  it('сравнивает пути независимо от записи', () => {
    const result = demoteWholeWrites(
      [write('./packages/web-docs/src/styles.css')],
      { index: 1, fromLine: 600 },
      TARGET,
    );

    expect(result.operations).toEqual([]);
  });
});

describe('пометка крупного файла в материале', () => {
  it('говорит, что исходник придёт частями, и не даёт считать его отсутствующим', () => {
    const note = renderChunkedNote({
      path: TARGET,
      summary: 'стили и токены темы',
      description: 'Описание файла',
      fragments: [
        {
          index: 0,
          fromLine: 1,
          toLine: 100,
          text: '',
          overlapsBefore: false,
          overlapsAfter: true,
        },
        {
          index: 1,
          fromLine: 90,
          toLine: 200,
          text: '',
          overlapsBefore: true,
          overlapsAfter: false,
        },
      ],
    });

    expect(note).toContain(TARGET);
    expect(note).toContain('частями (2)');
    expect(note).toContain('стили и токены темы');
    expect(note).toContain('Не утверждай, что исходника нет');
  });
});
