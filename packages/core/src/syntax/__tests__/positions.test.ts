import { describe, expect, it } from 'vitest';
import { parseContent } from '../parse';

/**
 * Смещения Tree-sitter приходят в единицах UTF-16, а не в байтах, но полагаться
 * на описание нельзя: суррогатная пара и CRLF сдвигают всё, что считает строки
 * арифметикой по байтам. Эти тесты держат ровно такие входы — кириллицу,
 * эмодзи и CRLF, — и падают, если перевод смещений снова станет байтовым.
 */

function parse(content: string, ext = '.ts') {
  return parseContent({ relPath: `sample${ext}`, ext, content });
}

describe('смещения и строки', () => {
  it('считает строки верно после кириллицы', () => {
    const content = ['const привет = "мир";', 'function run() {}'].join('\n');
    const run = parse(content).decls.find((decl) => decl.name === 'run');

    expect(run).toMatchObject({ fromLine: 2, toLine: 2 });
    expect(run?.snippet).toBe('function run() {}');
  });

  it('не сдвигает колонку из-за символов вне BMP', () => {
    const content = ['const emoji = "😀😀";', 'const run = () => 1;'].join('\n');
    const run = parse(content).decls.find((decl) => decl.name === 'run');

    // Объявление начинается с `const`, а не с имени: ключевое слово — часть сигнатуры.
    expect(run?.fromLine).toBe(2);
    expect(run?.fromColumn).toBe(0);
    expect(run?.snippet).toBe('const run = () => 1;');
  });

  it('понимает CRLF так же, как LF', () => {
    const lf = parse('const a = 1;\nfunction run() {}\n');
    const crlf = parse('const a = 1;\r\nfunction run() {}\r\n');

    expect(crlf.decls.find((decl) => decl.name === 'run')?.fromLine).toBe(2);
    expect(crlf.decls.map((decl) => decl.name)).toEqual(lf.decls.map((decl) => decl.name));
  });

  it('отдаёт сниппет из оригинала, включая отступы и переводы строк', () => {
    const content = ['class A {', '    run() {', '        return 1;', '    }', '}'].join('\n');
    const run = parse(content).decls.find((decl) => decl.name === 'run');

    expect(run?.snippet).toBe('run() {\n        return 1;\n    }');
    expect(run?.toLine).toBe(4);
  });

  it('не теряет объявление, если до него был текст на другом языке', () => {
    const content = [
      '// комментарий на русском: привет, мир',
      '// ещё строка',
      'export function run() {}',
    ].join('\n');
    const run = parse(content).decls.find((decl) => decl.name === 'run');

    expect(run?.fromLine).toBe(3);
    expect(run?.snippet).toBe('export function run() {}');
  });
});
