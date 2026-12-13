import type { Shape } from './json';
import { assembleXtxt, pathParts, type XtxtType, type XtxtValue } from './xtxtShape';

function valueType(value: unknown): XtxtType {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'string') return 'string';
  if (typeof value === 'boolean') return 'boolean';
  if (typeof value === 'number' && Number.isFinite(value)) return 'number';
  if (typeof value === 'object' && [null, Object.prototype].includes(Object.getPrototypeOf(value)))
    return 'object';
  throw new Error('Значение нельзя представить в XTXT');
}

function collect(value: unknown, path: string, entries: Map<string, XtxtValue>): void {
  pathParts(path);
  const type = valueType(value);
  const text =
    type === 'string'
      ? (value as string)
      : ['number', 'boolean'].includes(type)
        ? String(value)
        : '';
  entries.set(path, { path, type, text });
  if (Array.isArray(value)) {
    Array.from(value).forEach((child, index) => collect(child, `${path}.${index}`, entries));
  } else if (type === 'object') {
    Object.entries(value as Record<string, unknown>)
      .filter(([, child]) => child !== undefined)
      .forEach(([key, child]) => collect(child, `${path}.${key}`, entries));
  }
}

function payload(text: string): string {
  return text
    .split('\n')
    .map((line) => {
      const trimmed = line.trimStart();
      if (trimmed.startsWith('\\@end'))
        throw new Error('XTXT не сохраняет литеральную строку с обратной косой чертой перед @end');
      return trimmed.startsWith('@end') ? line.replace('@end', '\\@end') : line;
    })
    .join('\n');
}

/** Serialize typed data in the same profile requested from the model (also used by dry runs). */
export function serializeXtxt(value: unknown, shape: Shape): string {
  const entries = new Map<string, XtxtValue>();
  collect(value, '$', entries);
  assembleXtxt(entries, shape);
  const blocks = [...entries.values()].map(
    (entry) =>
      `@value(path=${entry.path}, type=${entry.type})\n\n${payload(entry.text)}\n\n@endvalue`,
  );
  return [...blocks, '@complete'].join('\n\n');
}

function shapeLines(shape: Shape, path: string): string[] {
  const hint = shape.hint ? ` — ${shape.hint.replace(/\s+/g, ' ')}` : '';
  const type = shape.kind === 'any' ? 'object/array/string/number/boolean/null' : shape.kind;
  const line = `${path}: ${type}${shape.optional ? ' (можно опустить)' : ''}${hint}`;
  if (shape.kind === 'object')
    return [
      line,
      ...Object.entries(shape.fields).flatMap(([key, child]) =>
        shapeLines(child, `${path}.${key}`),
      ),
    ];
  if (shape.kind === 'array') return [line, ...shapeLines(shape.of, `${path}.N`)];
  return [line];
}

/** Format instructions contain no alternate serialization language for the model to mix in. */
export function describeXtxt(shape: Shape): string {
  return [
    'ФОРМАТ ОТВЕТА: структурированный текст XTXT.',
    'Верни только блоки @value и завершающую строку @complete, без пояснений вокруг.',
    'Каждый объект, массив и отдельное значение получает свой независимый блок:',
    '@value(path=$.title, type=string)\nОбычный текст, в том числе Markdown и "кавычки".\n@endvalue',
    'Начни с корня path=$. Путь дочернего поля: $.имя; элемента массива: $.имя.0, $.имя.1.',
    'N в описании ниже означает последовательные индексы от 0 без пропусков.',
    'Объявляй каждый контейнер type=object или type=array отдельным блоком с пустым содержимым.',
    'Пустой массив — один блок type=array. Не вкладывай блоки друг в друга.',
    'type=string: содержимое буквально, без обрамляющих кавычек; многострочный текст допустим.',
    'type=number: одно конечное десятичное число; type=boolean: true или false; type=null: пусто.',
    'Имена и типы строго по описанию. Не повторяй пути и не пропускай обязательные поля.',
    'Строку содержимого, начинающуюся с @end, экранируй одной обратной косой чертой: \\@endvalue.',
    'Закрой каждый блок строкой @endvalue. Только после всех блоков поставь отдельную @complete.',
    'ПОЛЯ ОТВЕТА:',
    ...shapeLines(shape, '$'),
  ].join('\n');
}
