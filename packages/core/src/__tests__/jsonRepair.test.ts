import { describe, expect, it } from 'vitest';
import { extractJson, JsonExtractionError, S, validate } from '../system/io/json';

/**
 * Восстановление JSON проверяется через `extractJson` — единственную точку,
 * где ответ модели превращается в значение.
 *
 * Порядок в ней важен: обычный разбор идёт первым, и починка вмешивается
 * только при его отказе. Здесь и проверяется, что валидный ответ проходит
 * прежним путём, а восстановленный — тем же, что и любой другой.
 */

describe('восстановление JSON через jsonrepair', () => {
  it('разбирает обычный ответ без починки', () => {
    expect(extractJson('{"a": 1}')).toEqual({ a: 1 });
    expect(extractJson('Вот:```json\n{"a": 1}\n```')).toEqual({ a: 1 });
    const value = { code: '```json\n{"relPath: keep": "title: keep"}\n```' };
    expect(extractJson(JSON.stringify(value))).toEqual(value);
  });

  it('чинит висячую запятую', () => {
    expect(extractJson('{"a": 1,}')).toEqual({ a: 1 });
  });

  it('чинит одиночные кавычки', () => {
    expect(extractJson("{'a': 'b'}")).toEqual({ a: 'b' });
  });

  it('сохраняет восстановление URL без кавычек, в том числе рядом со слитым ключом', () => {
    expect(extractJson('{"url": https://example.com}')).toEqual({ url: 'https://example.com' });
    expect(extractJson('{"url":https://example.com/a//b,"relPath: a.ts"}')).toEqual({
      url: 'https://example.com/a//b',
      relPath: 'a.ts',
    });
  });

  it('сохраняет восстановление прямых и обратных типографских кавычек', () => {
    expect(extractJson('{"a": “ok”, "b": ”ok“}')).toEqual({ a: 'ok', b: 'ok' });
  });

  it('чинит слитые ключи в объектах, сохраняя типы литералов и экранирование', () => {
    const raw = String.raw`{"entries":[{"relPath: packages/web-docs/index.html","count: 2","enabled: true","missing: null","reason: title: \"значение\"","path: C:\\tmp"}]}`;
    expect(extractJson(raw)).toEqual({
      entries: [
        {
          relPath: 'packages/web-docs/index.html',
          count: 2,
          enabled: true,
          missing: null,
          reason: 'title: "значение"',
          path: 'C:\\tmp',
        },
      ],
    });
  });

  it('чинит потерянную кавычку ключа до извлечения вложенного объекта', () => {
    expect(extractJson('{"title: "шаг", "items":[{"name":"ok"}]}')).toEqual({
      title: 'шаг',
      items: [{ name: 'ok' }],
    });
  });

  it('не меняет значения массивов, корректные ключи с двоеточием и комментарии', () => {
    const raw =
      '{"key: genuine":4,"values":["relPath: keep","order: 1"], /* { "fake: nope" } */ "relPath: a.ts"}';
    expect(extractJson(raw)).toEqual({
      'key: genuine': 4,
      values: ['relPath: keep', 'order: 1'],
      relPath: 'a.ts',
    });
  });

  it('сохраняет некавыченные ключи и одиночные строки со скобками через jsonrepair', () => {
    expect(extractJson("{a: '}', b: '[text]'}")).toEqual({
      a: '}',
      b: '[text]',
    });
  });

  it.each(['{"a":{"b":1}', '{"a":[{"b":1}]', '{"relPath: a.ts", "items":[1,2'])(
    'не извлекает вложенный фрагмент и не дописывает оборванный корень: %s',
    (raw) => {
      try {
        extractJson(raw);
        throw new Error('Expected extraction failure');
      } catch (error) {
        expect(error).toBeInstanceOf(JsonExtractionError);
        expect(error).toMatchObject({ reason: 'unterminated', raw });
      }
    },
  );

  it('обрыв структуры остаётся обрывом: правила извлечения не меняются', () => {
    /**
     * `extractJson` передаёт в починку только сбалансированный фрагмент:
     * незакрытую структуру пакет дописал бы, но тогда обрыв перестал бы
     * отличаться от нормального ответа, а именно по этому различию
     * вызывающий выбирает лечение — уменьшить кусок, а не переспросить.
     */
    expect(() => extractJson('{"a": [1, 2')).toThrow(/не закрылась/);
  });

  it('значение из восстановленного ответа проходит прежнюю проверку схемы', () => {
    const value = extractJson('{"nodes": [{"name": "run", "kind": "функция"}]}');
    const shape = S.object({ nodes: S.array(S.object({ name: S.string(), kind: S.string() })) });

    expect(validate(value, shape)).toMatchObject({ ok: true });
  });

  it('передаёт невосстановимое вызывающему, а не подставляет пустое', () => {
    // Структура невозможна: пакет отказывается угадывать.
    expect(() => extractJson('{"steps": [1,2,,,3]}')).toThrow(/битый/);
  });

  it('пустой ответ остаётся отдельным случаем', () => {
    expect(() => extractJson('   ')).toThrow(/пустой/);
  });

  it('проза без структуры — не поломка, а отсутствие JSON', () => {
    expect(() => extractJson('никакого json здесь нет')).toThrow(/прозой/);
  });
});
