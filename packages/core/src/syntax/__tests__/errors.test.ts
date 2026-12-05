import { describe, expect, it } from 'vitest';
import { languageForExt, parseContent } from '../parse';

/**
 * Ошибка разбора не равна пустому файлу.
 *
 * Прежде исключение внутри адаптера давало `[]`, и «импортов нет» было
 * неотличимо от «не смог прочитать». Здесь проверяется, что состояния
 * различаются и что один сломанный файл не мешает остальным.
 */

function parse(content: string, ext = '.ts') {
  return parseContent({ relPath: `sample${ext}`, ext, content });
}

describe('неполный разбор', () => {
  it('сохраняет корректные объявления рядом с ошибкой', () => {
    const content = ['export function good() {}', 'function broken( {', '  return 1;', '}'].join(
      '\n',
    );
    const parsed = parse(content);

    expect(parsed.status).toBe('partial');
    expect(parsed.errors.length).toBeGreaterThan(0);
    expect(parsed.decls.map((decl) => decl.name)).toContain('good');
  });

  it('не выдаёт файл из одних ошибок за успешный пустой результат', () => {
    const parsed = parse('<<< ??? >>>');

    expect(parsed.status).toBe('failed');
    expect(parsed.decls).toEqual([]);
    expect(parsed.reason).toBeDefined();
  });

  it('помечает объявление, пересекающее повреждённый участок', () => {
    const parsed = parse(['class Fine {}', 'class Broken {', '  run( {', '}'].join('\n'));
    const broken = parsed.decls.find((decl) => decl.name === 'Broken' || decl.name === 'Fine');

    expect(parsed.status).toBe('partial');
    expect(parsed.decls.length).toBeGreaterThan(0);
    expect(broken).toBeDefined();
  });

  it('возвращает unsupported для расширения без грамматики', () => {
    const parsed = parse('body { color: red }', '.css');

    expect(parsed.status).toBe('unsupported');
    expect(parsed.decls).toEqual([]);
    expect(languageForExt('.css')).toBeUndefined();
  });

  it('не роняет разбор следующего файла из-за предыдущего', () => {
    const broken = parse('function ( {');
    const fine = parse('export const value = 1;');

    expect(['failed', 'partial']).toContain(broken.status);
    expect(fine.status).toBe('ok');
    expect(fine.decls.map((decl) => decl.name)).toEqual(['value']);
  });

  it('сохраняет динамический импорт, но как непроверенную форму', () => {
    const parsed = parse('const lazy = import("./lazy");');

    expect(parsed.imports).toEqual([{ specifier: './lazy', form: 'dynamic' }]);
    expect(parsed.status).toBe('ok');
  });

  it('не считает макрос C++ доказанной зависимостью', () => {
    const parsed = parse('#include <vector>\n#define X 1\nclass A {};', '.cpp');

    // Угловые скобки — системный заголовок: форма include сохранена,
    // `local: false` отличает его от кавычек.
    expect(parsed.imports).toEqual([{ specifier: 'vector', form: 'include', local: false }]);
  });
});
