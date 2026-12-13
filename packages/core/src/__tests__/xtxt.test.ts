import { describe, expect, it } from 'vitest';
import { S, type Shape } from '../system/io/json';
import { describeXtxt, extractXtxt, serializeXtxt, XtxtExtractionError } from '../system/io/xtxt';

const block = (path: string, type: string, text = '') =>
  `@value(path=${path}, type=${type})\n${text}\n@endvalue`;
const document = (...blocks: string[]) => [...blocks, '@complete'].join('\n\n');
const shape = S.object({
  title: S.string(),
  items: S.array(S.object({ name: S.string(), active: S.boolean(), score: S.number() })),
  optional: S.optional(S.string()),
});

describe('Cognidoc XTXT', () => {
  it('round-trips nested data without changing scalar types or empty arrays', () => {
    const value = { title: 'Обзор', items: [{ name: 'CLI', active: false, score: -1.25e3 }] };
    expect(extractXtxt(serializeXtxt(value, shape), shape)).toEqual(value);
    expect(extractXtxt(serializeXtxt({ title: '', items: [] }, shape), shape)).toEqual({
      title: '',
      items: [],
    });
  });

  it('supports root and nested arrays, explicit any values, and null', () => {
    const array = S.array(S.array(S.string()));
    const value = [[], ['a', 'b']];
    expect(extractXtxt(serializeXtxt(value, array), array)).toEqual(value);
    const any: Shape = { kind: 'any' };
    const dynamic = { value: null, list: [true, 2, '3', {}] };
    expect(extractXtxt(serializeXtxt(dynamic, any), any)).toEqual(dynamic);
  });

  it('preserves multiline Markdown, colons, quotes, backslashes and escaped fence lines', () => {
    const text =
      '\n# Title\nName: "value"\n```ts\nconst path = "C:\\src";\n```\n@endvalue\n  @endcode\n\n';
    const encoded = serializeXtxt(text, S.string());
    expect(encoded).toContain('\\@endvalue');
    expect(extractXtxt(encoded, S.string())).toBe(text);
  });

  it('retains supported raw payload semantics and CRLF', () => {
    const raw = document(block('$', 'string', 'line one\nName: second\n"third"')).replace(
      /\n/g,
      '\r\n',
    );
    expect(extractXtxt(raw, S.string())).toBe('line one\nName: second\n"third"');
  });

  it('uses schema instructions without asking the model for the other wire format', () => {
    const prompt = describeXtxt(shape);
    expect(prompt).not.toMatch(/json/i);
    expect(prompt).toContain('$.items.N.name: string');
    expect(prompt).toContain('$.optional: string (можно опустить)');
    expect(prompt).toContain('@complete');
  });

  it.each([
    '',
    block('$', 'string', 'text'),
    '@value(path=$, type=string)\ntext\n@complete',
    document(block('$', 'string', 'text')) + '\nextra',
    document(block('$', 'string', 'text')) + '\n@complete',
    '@xtxt()\n' + document(block('$', 'string', 'text')),
    document('@include(src=private.txt)', block('$', 'string', 'text')),
    document(block('$', 'string', 'text').replace('type=string)', 'type=string) ignored ()')),
  ])('rejects incomplete or extraneous document structure: %s', (raw) => {
    expect(() => extractXtxt(raw, S.string())).toThrow(XtxtExtractionError);
    try {
      extractXtxt(raw, S.string());
    } catch (error) {
      expect(error).toMatchObject({ raw });
    }
  });

  it.each([
    document(block('$', 'object'), block('$.title', 'string', 'x')),
    document(
      block('$', 'object'),
      block('$.title', 'string'),
      block('$.items', 'array'),
      block('$.extra', 'string'),
    ),
    document(
      block('$', 'object'),
      block('$.title', 'string'),
      block('$.items', 'array'),
      block('$.items.1', 'object'),
    ),
    document(
      block('$', 'object'),
      block('$.title', 'string'),
      block('$.items', 'array'),
      block('$.items.0', 'object'),
    ),
    document(
      block('$', 'object'),
      block('$.title', 'string'),
      block('$.title', 'string'),
      block('$.items', 'array'),
    ),
    document(block('$', 'object').replace('type=object', 'type=object, type=object')),
    document(block('$', 'object').replace('type=object', 'type=object, unknown=yes')),
    document(block('$', 'object'), block('$.__proto__', 'object')),
    document(block('$', 'object'), block('$.constructor', 'object')),
    document(block('$', 'object'), block('$.missing.child', 'string')),
    document(block('$', 'object', 'not empty')),
    document(block('$', 'array')),
  ])('rejects invalid typed trees instead of dropping entries: %s', (raw) => {
    expect(() => extractXtxt(raw, shape)).toThrow(XtxtExtractionError);
  });

  it.each(['NaN', 'Infinity', '0x10', '1abc', ''])('rejects non-decimal numbers: %s', (text) => {
    expect(() => extractXtxt(document(block('$', 'number', text)), S.number())).toThrow();
  });

  it('rejects incompatible scalar payloads and scalar children', () => {
    expect(() => extractXtxt(document(block('$', 'boolean', 'yes')), S.boolean())).toThrow();
    expect(() => extractXtxt(document(block('$', 'null', 'null')), { kind: 'any' })).toThrow();
    expect(() =>
      extractXtxt(document(block('$', 'string'), block('$.a', 'string')), S.string()),
    ).toThrow();
  });

  it('rejects sparse arrays and unsafe serialized values explicitly', () => {
    expect(() => serializeXtxt(new Array(2), S.array(S.string()))).toThrow();
    expect(() => serializeXtxt({ title: 'x' }, shape)).toThrow();
    expect(() => serializeXtxt('\\@endvalue', S.string())).toThrow(/XTXT/);
    expect(() => serializeXtxt(new Date(), { kind: 'any' })).toThrow();
  });
});
