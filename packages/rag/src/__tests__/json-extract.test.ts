import { describe, expect, it } from 'vitest';
import { extractJson } from '../json';

/**
 * Восстановление в RAG: та же двухступенчатая схема, что в ядре.
 *
 * Здесь важно, что обычный разбор идёт первым и что правило извлечения
 * (от первой `{` до последней `}`) не меняется — починка получает тот же
 * фрагмент, а не весь ответ.
 */

describe('extractJson с восстановлением', () => {
  it('разбирает валидный ответ прежним путём', () => {
    expect(extractJson('{"edit": ["a"]}')).toEqual({ edit: ['a'] });
  });

  it('чинит висячую запятую', () => {
    expect(extractJson('{"edit": ["a"],}')).toEqual({ edit: ['a'] });
  });

  it('чинит ключ без кавычек', () => {
    expect(extractJson('{edit: ["a"]}')).toEqual({ edit: ['a'] });
  });

  it('берёт объект из прозы вокруг', () => {
    expect(extractJson('план: {"edit": []} — готово')).toEqual({ edit: [] });
  });

  it('без JSON отказывает прежней формулировкой', () => {
    expect(() => extractJson('никакого json')).toThrow(/без JSON/);
  });

  it('невосстановимое отказывает как повреждённое', () => {
    expect(() => extractJson('{"steps": [1,2,,,3]}')).toThrow(/повреждённый/);
  });
});
