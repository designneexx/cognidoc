import { describe, expect, it } from 'vitest';
import { applyPatch, applyToText } from '../patch';

/**
 * Замена участка: проверяется не «работает ли», а «не заменит ли не то».
 *
 * Успешная правка видна и без тестов. Цена ошибки другая: неоднозначный
 * якорь или промах по отступу заменяет соседний участок и пишет испорченный
 * файл молча. Поэтому отказы — половина случаев здесь.
 */

const FILE = ['function run() {', '  const raw = read();', '  return raw;', '}', ''].join('\n');

describe('applyPatch', () => {
  it('заменяет найденный участок', () => {
    const outcome = applyPatch(FILE, '  return raw;', '  if (!raw) return null;\n  return raw;');

    expect(outcome).toEqual({
      ok: true,
      text: expect.stringContaining('if (!raw) return null;'),
    });
  });

  it('не трогает остальной текст файла', () => {
    const outcome = applyPatch(FILE, '  const raw = read();', '  const raw = read(1);');

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;

    expect(outcome.text.startsWith('function run() {')).toBe(true);
    expect(outcome.text.endsWith('}\n')).toBe(true);
  });

  it('находит участок без учёта ведущего отступа', () => {
    const reindented = 'const raw = read();';
    const outcome = applyPatch(FILE, reindented, 'const raw = read(2);');

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;

    // Отступ берётся из файла: модель переотступает, файл — нет.
    expect(outcome.text).toContain('  const raw = read(2);');
  });

  it('отказывает, когда фрагмента в файле нет', () => {
    const outcome = applyPatch(FILE, 'const missing = 1;', 'const other = 2;');

    expect(outcome).toMatchObject({ ok: false, reason: expect.stringContaining('не найден') });
  });

  it('отказывает, когда фрагмент встречается дважды', () => {
    const twice = 'const a = 1;\nconst b = 2;\nconst a = 1;\n';
    const outcome = applyPatch(twice, 'const a = 1;', 'const a = 3;');

    expect(outcome).toMatchObject({ ok: false, reason: expect.stringContaining('2 раз') });
  });

  it('отказывает на пустом фрагменте, а не заменяет начало файла', () => {
    expect(applyPatch(FILE, '\n\n', 'x')).toMatchObject({ ok: false });
    expect(applyPatch(FILE, '', 'x')).toMatchObject({ ok: false });
  });

  it('сохраняет CRLF-переводы строк', () => {
    const crlf = 'function run() {\r\n  return 1;\r\n}\r\n';
    const outcome = applyPatch(crlf, '  return 1;', '  return 2;');

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;

    expect(outcome.text).toBe('function run() {\r\n  return 2;\r\n}\r\n');
  });

  it('принимает якорь из ответа модели в CRLF и находит его в LF-файле', () => {
    const outcome = applyPatch(FILE, '  return raw;\r\n', '  return raw ?? null;');

    expect(outcome.ok).toBe(true);
  });

  it('пустая замена удаляет участок', () => {
    const outcome = applyPatch(FILE, '  const raw = read();\n', '');

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;

    expect(outcome.text).not.toContain('const raw = read();');
  });

  it('игнорирует пустые строки по краям якоря', () => {
    const outcome = applyPatch(FILE, '\n\n  return raw;\n\n', '  return 0;');

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;

    expect(outcome.text).toContain('  return 0;');
  });
});

describe('applyToText', () => {
  it('write отдаёт содержимое как есть, не читая файл', () => {
    const outcome = applyToText({ op: 'write', path: 'a.ts', content: 'next' }, 'before');

    expect(outcome).toEqual({ ok: true, text: 'next' });
  });

  it('patch применяется к текущему тексту', () => {
    const outcome = applyToText(
      { op: 'patch', path: 'a.ts', find: 'before', replace: 'after' },
      'before',
    );

    expect(outcome).toEqual({ ok: true, text: 'after' });
  });

  it('операция без текста — отказ с причиной', () => {
    const outcome = applyToText({ op: 'delete', path: 'a.ts' }, 'before');

    expect(outcome).toMatchObject({ ok: false, reason: expect.stringContaining('delete') });
  });
});
