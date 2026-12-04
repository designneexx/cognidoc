/**
 * Разбор JSON от модели, который переживает поломки пунктуации.
 *
 * `JSON.parse` падает на первой же ошибке, и слабая модель ошибается ровно
 * в пунктуации: `"title:` без закрывающей кавычки, кавычки-ёлочки, висячая
 * запятая. По смыслу такой ответ верен — шаги и операции в нём есть, — и
 * терять его целиком значит платить за повтор, который может дать то же самое.
 *
 * Поэтому здесь две ступени: обычный разбор, затем починка пунктуации и
 * повторный разбор. Починка не додумывает содержание: она только приводит
 * кавычки и запятые к JSON. Если и это не помогло, причина возвращается
 * наружу — по ней планировщик решает, просить ли ответ заново.
 */

import { repairOrUndefined } from '../json';

export type LenientJson =
  | {
      value: unknown;
      repaired: string[];
      /**
       * Ответ был оборван, но починка закрыла структуру.
       *
       * `jsonrepair` умеет дописывать недостающие скобки и кавычки: разбор
       * «удаётся», хотя последняя строка — обрывок. Без этого признака
       * недописанный `content` записи выглядел готовым файлом и применялся.
       */
      truncated: boolean;
    }
  | { problem: string; kind: 'empty' | 'syntax' | 'truncated'; excerpt: string };

const FENCES = /```[a-zA-Z]*\n?/g;
const SMART = /[“”]/;

/**
 * Ключ без закрывающей кавычки — единственная поломка, которую `jsonrepair`
 * не берёт.
 *
 * Она же самая частая у слабой модели: `"title: "шаг"`. Пакет видит здесь
 * строку `title: ` и падает на `Colon expected`, поэтому такая запись
 * чинится до него.
 *
 * Разбор посимвольный и с учётом состояния: нужна позиция после `{`, `[`
 * или запятой вне строки, иначе правило задевало бы значения. Регулярное
 * выражение здесь уже ошибалость дважды: цепляло исправные ключи и съедало
 * значения — фиксированный шаблон не выражает «снаружи строки».
 */
export function closeKeys(text: string): { text: string; fixed: boolean } {
  let out = '';
  let fixed = false;
  let quote: string | null = null;
  let expectKey = false;
  let index = 0;

  /**
   * Стек контейнеров: позиция ключа существует только в объекте.
   *
   * Без него правило деления `"имя: значение"` задевало бы строки-значения
   * в массивах — там после запятой идёт следующий элемент, а не имя поля.
   */
  const stack: ('object' | 'array')[] = [];

  while (index < text.length) {
    const char = text[index]!;

    if (quote) {
      out += char;

      if (char === '\\') {
        out += text[index + 1] ?? '';
        index += 2;
        continue;
      }

      if (char === quote) quote = null;
      index += 1;
      continue;
    }

    if (char === '{' || char === '[') {
      out += char;
      stack.push(char === '{' ? 'object' : 'array');
      expectKey = char === '{';
      index += 1;
      continue;
    }

    if (char === '}' || char === ']') {
      out += char;
      stack.pop();
      expectKey = false;
      index += 1;
      continue;
    }

    if (char === ',') {
      out += char;
      expectKey = stack[stack.length - 1] === 'object';
      index += 1;
      continue;
    }

    /**
     * Позиция ключа. Имя без кавычек (`{title:`) — ставим обе кавычки;
     * открытая кавычка с потерянной закрывающей — ищем двоеточие сразу
     * за именем и дописываем кавычку перед ним.
     */
    if (expectKey && /[A-Za-z_$]/.test(char)) {
      const name = /^[A-Za-z_$][\w$]*/.exec(text.slice(index))?.[0] ?? '';
      const at = index + name.length;
      const colon = /^\s*:/.exec(text.slice(at));

      if (colon && name.length > 0) {
        out += `"${name}":`;
        fixed = true;
        expectKey = false;
        index = at + colon[0].length;
        continue;
      }
    }

    if (expectKey && (char === '"' || SMART.test(char))) {
      const end = closingQuoteAt(text, index);
      const content = end === -1 ? '' : text.slice(index + 1, end);
      const name = /^[A-Za-z_$][\w$]*/.exec(content)?.[0] ?? '';
      const after = content.slice(name.length);
      const colon = name.length > 0 ? /^\s*:/.exec(after) : null;

      /**
       * Ключ, слитый со значением: `"file: packages/a.tsx"`.
       *
       * Двоеточие попало внутрь кавычек, и весь член объекта стал одной
       * строкой — `JSON.parse` видит строку там, где ждал имя поля, и падает
       * с «Unexpected string». Разделение механическое: имя до первого
       * двоеточия, остаток — в значение. Смысл полей от этого не меняется,
       * а ответ перестаёт теряться целиком.
       */
      if (colon && end !== -1) {
        const value = after.slice(colon[0].length).trimStart();

        if (value.length > 0) {
          // Число остаётся числом: `"order: 1"` — это поле-счётчик, и строка
          // `"1"` сломала бы схему сильнее, чем сама поломка пунктуации.
          const literal = /^(?:-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)$/u.test(value);
          out += literal ? `"${name}": ${value}` : `"${name}": "${value}"`;
          fixed = true;
          expectKey = false;
          index = end + 1;
          continue;
        }

        // Потерянная закрывающая кавычка: `"title: "шаг"`.
        out += `"${name}":`;
        fixed = true;
        expectKey = false;
        index += 1 + name.length + colon[0].length;
        continue;
      }

      // Исправная запись: кавычка после имени на месте — копируем как есть.
      if (name.length > 0 && end === index + 1 + name.length) {
        out += `"${name}"`;
        expectKey = false;
        index = end + 1;
        continue;
      }

      // Это не ключ, а значение строки — пусть разбирается как строка.
      quote = char === '"' ? '"' : char;
      out += '"';
      index += 1;
      continue;
    }

    if (char === '"') {
      quote = '"';
      out += char;
      index += 1;
      continue;
    }

    out += char;
    // Отступы между элементами не отменяют позицию ключа: ответ приходит
    // с переносами и пробелами, и раньше первый же пробел её и сбрасывал.
    if (!/\s/u.test(char)) expectKey = false;
    index += 1;
  }

  return { text: out, fixed };
}

/** Индекс парной закрывающей кавычки, начиная сразу после открывающей. */
function closingQuoteAt(text: string, start: number): number {
  const close = text[start] === '“' || text[start] === '”' ? '”' : '"';

  for (let index = start + 1; index < text.length; index += 1) {
    const char = text[index]!;

    if (char === '\\') {
      index += 1;
      continue;
    }

    if (char === close) return index;
  }

  return -1;
}

function stripFences(raw: string): string {
  return raw.replace(FENCES, '').replace(/```/g, '');
}

/**
 * Объект верхнего уровня: проза вокруг модели не мешает.
 *
 * Конец берётся по последней `}`, только если она действительно закрывает
 * корень. У оборванного ответа последняя `}` — это закрытие вложенного шага:
 * отрезав по ней, мы теряли хвост структуры, и починка получала текст,
 * который обрезан по построению. В таком случае возвращается всё до конца —
 * дописать закрывающие скобки дело починки.
 */
function objectSlice(text: string): string | undefined {
  const start = text.indexOf('{');
  if (start === -1) return undefined;

  if (!balanced(text)) return text.slice(start);

  const end = text.lastIndexOf('}');
  if (end <= start) return undefined;

  return text.slice(start, end + 1);
}

/** Структура закрыта: скобки сходятся вне строк. */
export function balanced(text: string): boolean {
  let depth = 0;
  let quote: string | null = null;

  for (let i = 0; i < text.length; i++) {
    const char = text[i]!;

    if (quote) {
      if (char === '\\') {
        i += 1;
        continue;
      }
      if (char === quote) quote = null;
      continue;
    }

    if (char === '"' || SMART.test(char)) {
      quote = char === '"' ? '"' : char;
      continue;
    }

    if (char === '{' || char === '[') depth += 1;
    else if (char === '}' || char === ']') depth -= 1;
  }

  return depth <= 0;
}

function excerptOf(raw: string): string {
  return stripFences(raw).replace(/\s+/g, ' ').trim().slice(0, 240);
}

export function parseLenientJson(raw: string): LenientJson {
  const text = stripFences(raw).trim();

  if (text.length === 0) {
    return { problem: 'модель вернула пустой ответ', kind: 'empty', excerpt: '' };
  }

  /** Структура закрыта до починки: иначе ответ оборван, а не испорчен. */
  const closed = balanced(text);
  const slice = objectSlice(text);

  if (!slice) {
    return {
      problem: 'в ответе нет JSON-объекта',
      kind: closed ? 'syntax' : 'truncated',
      excerpt: excerptOf(raw),
    };
  }

  try {
    return { value: JSON.parse(slice), repaired: [], truncated: !closed };
  } catch {
    // Первая поломка пунктуации — повод починить, а не отказываться.
  }

  /**
   * Починка в две ступени, и порядок здесь важен.
   *
   * Сначала — ключ без закрывающей кавычки: пакет `jsonrepair` такую запись
   * не разбирает и падает на ней, не добравшись до остального. Затем пакет
   * чинит висячие запятые, одиночные кавычки и оборванные структуры.
   * Ни одна ступень не додумывает содержание: только пунктуация.
   */
  const keys = closeKeys(slice);
  const repaired = repairOrUndefined(keys.text);

  if (repaired !== undefined) {
    try {
      return {
        value: JSON.parse(repaired),
        repaired: changedParts(slice, repaired, keys.fixed),
        truncated: !closed,
      };
    } catch {
      // Починка вернула текст, который всё равно не разбирается — исход прежний.
    }
  }

  return {
    problem: closed
      ? 'JSON повреждён: скобки сходятся, но структура не разбирается'
      : 'ответ оборван: структура не закрыта',
    kind: closed ? 'syntax' : 'truncated',
    excerpt: excerptOf(raw),
  };
}

/**
 * Что именно изменила починка — для диагностики, не для решения.
 *
 * Пакет не отдаёт список правок, а сообщать «починено» без подробностей
 * значит лишить отчёт того, ради чего он нужен: `repaired` уходит в `Attempt`
 * и виден в логе прогона.
 */
function changedParts(before: string, after: string, keyFixed: boolean): string[] {
  if (before === after && !keyFixed) return [''];

  const parts: string[] = [];

  if (keyFixed) parts.push('ключ без закрывающей кавычки');
  if (/"[A-Za-z_$][\w$]*:\s/.test(before)) parts.push('ключ слит со значением');
  if (/,\s*[}\]]/.test(before)) parts.push('висячая запятая');
  if (/[“”«»]/.test(before)) parts.push('кавычки заменены на прямые');
  if (/'/.test(before) && !/'/.test(after)) parts.push('одиночные кавычки заменены на двойные');

  return parts.length > 0 ? parts : ['пунктуация приведена к JSON'];
}
