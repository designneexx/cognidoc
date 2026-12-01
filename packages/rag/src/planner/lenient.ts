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

export type LenientJson =
  | { value: unknown; repaired: string[] }
  | { problem: string; kind: 'empty' | 'syntax' | 'truncated'; excerpt: string };

const FENCES = /```[a-zA-Z]*\n?/g;
const SMART = /[“”]/;
const KEY_CHAR = /[A-Za-z0-9_\-@$.]/;
const SPACE = /\s/;

function stripFences(raw: string): string {
  return raw.replace(FENCES, '').replace(/```/g, '');
}

/** Объект верхнего уровня: проза вокруг модели не мешает. */
function objectSlice(text: string): string | undefined {
  const start = text.indexOf('{');
  if (start === -1) return undefined;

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

/** Идентификатор ключа, начиная с позиции: `title`, `file`, `why`. */
function readKey(text: string, from: number): { name: string; next: number } {
  let index = from;
  let name = '';

  while (index < text.length && KEY_CHAR.test(text[index]!)) {
    name += text[index];
    index += 1;
  }

  while (index < text.length && SPACE.test(text[index]!)) index += 1;

  return { name, next: index };
}

/**
 * Починка пунктуации.
 *
 * Ключ без закрывающей кавычки распознаётся только в позиции ключа — после
 * `{` или `,`. Без этого правило задевало бы строковые значения: `"title:
 * привет"` — текст, а не ключ, и кавычку там вставлять нельзя.
 */
export function repairStructure(text: string): { text: string; fixes: string[] } {
  const fixes: string[] = [];
  let out = '';
  let expectKey = false;
  let index = 0;

  while (index < text.length) {
    const char = text[index]!;

    if (char === '{') {
      out += char;
      expectKey = true;
      index += 1;
      continue;
    }

    if (char === '[' || char === ':') {
      out += char;
      expectKey = false;
      index += 1;
      continue;
    }

    if (char === ',') {
      out += char;
      expectKey = true;
      index += 1;
      continue;
    }

    /**
     * Ключ: кавычка, идентификатор, двоеточие. Если после идентификатора
     * сразу идёт `:`, закрывающая кавычка потеряна — её и вставляем.
     */
    if (expectKey && (char === '"' || SMART.test(char))) {
      const key = readKey(text, index + 1);

      if (key.name && text[key.next] === ':') {
        out += `"${key.name}":`;
        fixes.push(`ключ «${key.name}» без закрывающей кавычки`);
        index = key.next + 1;
        expectKey = false;
        continue;
      }
    }

    /** Голый ключ: `{title: "…"}`. */
    if (expectKey && /[A-Za-z_]/.test(char)) {
      const key = readKey(text, index);

      if (key.name && text[key.next] === ':') {
        out += `"${key.name}":`;
        fixes.push(`ключ «${key.name}» без кавычек`);
        index = key.next + 1;
        expectKey = false;
        continue;
      }
    }

    /** Строковое значение: копируется дословно, ёлочки становятся прямыми. */
    if (char === '"' || SMART.test(char)) {
      out += '"';
      if (char !== '"') fixes.push('кавычка-ёлочка заменена на прямую');

      let cursor = index + 1;

      while (cursor < text.length) {
        const inner = text[cursor]!;

        if (inner === '\\') {
          out += inner + (text[cursor + 1] ?? '');
          cursor += 2;
          continue;
        }

        if (inner === '"' || SMART.test(inner)) {
          out += '"';
          cursor += 1;
          break;
        }

        out += inner;
        cursor += 1;
      }

      index = cursor;
      continue;
    }

    out += char;
    index += 1;
  }

  const withoutTrailing = out.replace(/,(\s*[}\]])/g, '$1');
  if (withoutTrailing !== out) fixes.push('висячая запятая удалена');

  return { text: withoutTrailing, fixes };
}

function excerptOf(raw: string): string {
  return stripFences(raw).replace(/\s+/g, ' ').trim().slice(0, 240);
}

export function parseLenientJson(raw: string): LenientJson {
  const text = stripFences(raw).trim();

  if (text.length === 0) {
    return { problem: 'модель вернула пустой ответ', kind: 'empty', excerpt: '' };
  }

  const slice = objectSlice(text);

  if (!slice) {
    return {
      problem: 'в ответе нет JSON-объекта',
      kind: balanced(text) ? 'syntax' : 'truncated',
      excerpt: excerptOf(raw),
    };
  }

  try {
    return { value: JSON.parse(slice), repaired: [] };
  } catch {
    // Первая поломка пунктуации — повод починить, а не отказываться.
  }

  const fixed = repairStructure(slice);

  try {
    return { value: JSON.parse(fixed.text), repaired: fixed.fixes };
  } catch {
    return {
      problem: balanced(text)
        ? 'JSON повреждён: скобки сходятся, но структура не разбирается'
        : 'ответ оборван: структура не закрыта',
      kind: balanced(text) ? 'syntax' : 'truncated',
      excerpt: excerptOf(raw),
    };
  }
}
