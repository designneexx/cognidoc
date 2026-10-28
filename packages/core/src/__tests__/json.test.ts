import { describe, it, expect } from 'vitest';
import { extractJson, validate, describeShape, stubFromShape, S } from '../system/io/json';

/**
 * Разбор ответа модели. Прежняя версия резала фенсы регуляркой
 * и брала первую скобку до последней — оба приёма ломаются на реальных ответах.
 */

describe('extractJson', () => {
  it('берёт чистый JSON', () => {
    expect(extractJson('{"a":1}')).toEqual({ a: 1 });
  });

  it('берёт JSON из markdown-ограждения', () => {
    expect(extractJson('```json\n{"a":1}\n```')).toEqual({ a: 1 });
  });

  it('берёт JSON, когда до него идёт проза', () => {
    const raw = 'Вот результат анализа:\n\n```json\n{"a":1}\n```\n\nНадеюсь, это поможет.';
    expect(extractJson(raw)).toEqual({ a: 1 });
  });

  it('не сбивается на скобке внутри строкового литерала', () => {
    const raw = '{"code": "function f() { return 1; }", "ok": true}';
    expect(extractJson(raw)).toEqual({ code: 'function f() { return 1; }', ok: true });
  });

  it('не сбивается на экранированной кавычке', () => {
    const raw = '{"quote": "он сказал \\"да\\" и ушёл"}';
    expect(extractJson(raw)).toEqual({ quote: 'он сказал "да" и ушёл' });
  });

  it('чинит висячую запятую', () => {
    expect(extractJson('{"a":1,}')).toEqual({ a: 1 });
    expect(extractJson('{"list":[1,2,]}')).toEqual({ list: [1, 2] });
  });

  it('разбирает массив верхнего уровня', () => {
    expect(extractJson('Держи: [1,2,3]')).toEqual([1, 2, 3]);
  });

  it('бросает, когда JSON отсутствует', () => {
    expect(() => extractJson('Извините, я не могу выполнить эту задачу.')).toThrow();
  });
});

describe('validate', () => {
  const shape = S.object({
    name: S.string(),
    confidence: S.number(0, 1),
    tags: S.array(S.string()),
  });

  it('пропускает корректную структуру', () => {
    const result = validate(
      { name: 'x', confidence: 0.5, tags: ['a'] },
      shape,
    );
    expect(result.ok).toBe(true);
  });

  it('приводит число, пришедшее строкой', () => {
    const result = validate<{ confidence: number }>(
      { name: 'x', confidence: '0.7', tags: [] },
      shape,
    );
    expect(result.ok && result.value.confidence).toBe(0.7);
  });

  it('зажимает число в границы схемы', () => {
    const result = validate<{ confidence: number }>(
      { name: 'x', confidence: 42, tags: [] },
      shape,
    );
    expect(result.ok && result.value.confidence).toBe(1);
  });

  it('оборачивает одиночное значение в массив', () => {
    const result = validate<{ tags: string[] }>(
      { name: 'x', confidence: 0.5, tags: 'один' },
      shape,
    );
    expect(result.ok && result.value.tags).toEqual(['один']);
  });

  it('выбрасывает битый элемент, но сохраняет остальной массив', () => {
    const listShape = S.object({
      items: S.array(S.object({ id: S.string() })),
    });
    const result = validate<{ items: { id: string }[] }>(
      { items: [{ id: 'a' }, { wrong: 1 }, { id: 'b' }] },
      listShape,
    );
    expect(result.ok && result.value.items).toEqual([{ id: 'a' }, { id: 'b' }]);
  });

  it('сообщает об отсутствии обязательного поля', () => {
    const result = validate({ confidence: 0.5, tags: [] }, shape);
    expect(result.ok).toBe(false);
    expect(result.ok === false && result.errors[0]).toContain('name');
  });

  it('не требует необязательного поля', () => {
    const optionalShape = S.object({ a: S.string(), b: S.optional(S.string()) });
    expect(validate({ a: 'x' }, optionalShape).ok).toBe(true);
  });
});

describe('схема как единственный источник формы', () => {
  const shape = S.object({
    title: S.string('название'),
    score: S.number(0, 1),
    points: S.array(S.string('пункт')),
  });

  it('describeShape даёт скелет с подсказками', () => {
    const described = describeShape(shape);
    expect(described).toContain('"title"');
    expect(described).toContain('название');
    expect(described).toContain('"points"');
  });

  it('заглушка сухого прогона проходит собственную валидацию', () => {
    // Свойство, на котором держится режим --dry: заглушка по схеме
    // обязана быть валидной по той же схеме.
    const stub = stubFromShape(shape);
    expect(validate(stub, shape).ok).toBe(true);
  });
});
