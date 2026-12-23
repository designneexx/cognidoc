import { describe, expect, it } from 'vitest';
import { estimateCodeLines } from '../code-lines';

describe('объём кода без синтаксического дерева', () => {
  it('пропускает пустые строки, скобки и отдельные комментарии', () => {
    const source = [
      '/* описание',
      '   функции */',
      'export function run() {',
      '  // сначала вызов',
      '  work();',
      '',
      '  return 1;',
      '} /* конец */',
      'function one() { return 2; }',
    ].join('\r\n');
    expect(estimateCodeLines(source, 'lib.ts')).toBe(3);
    expect(estimateCodeLines('', 'lib.ts')).toBe(0);
  });

  it('учитывает язык файла и не обрабатывает комментарии после очистки по дереву', () => {
    expect(estimateCodeLines('# comment\nvalue = 0', 'config.py')).toBe(1);
    expect(estimateCodeLines('# Title\nvalue', 'README.md')).toBe(2);
    expect(estimateCodeLines('// текст внутри строки\n}\n')).toBe(1);
  });
});
