/** Конец строкового литерала; экранированные кавычки принадлежат значению. */
export function quoteEnd(text: string, start: number): number {
  const close = text[start] === '“' || text[start] === '”' ? '"“”' : text[start]!;
  for (let index = start + 1; index < text.length; index++) {
    if (text[index] === '\\') index++;
    else if (close.includes(text[index]!)) return index;
  }
  return -1;
}

/** jsonrepair допускает URL без кавычек: их // не начинают комментарий. */
export function urlEnd(text: string, start: number): number | undefined {
  if (!'hfmdi'.includes(text[start] ?? '')) return;
  const url = /^(?:https?|ftp|mailto|file|data|irc):\/\/[-A-Za-z0-9._~:/?#@!$&'()*+;=]*/.exec(
    text.slice(start),
  );
  return url ? start + url[0].length : undefined;
}

/** Комментарии пропускаются как данные для jsonrepair, без интерпретации их скобок. */
export function commentEnd(text: string, start: number): number | undefined {
  if (text.startsWith('//', start)) {
    const end = text.indexOf('\n', start + 2);
    return end < 0 ? text.length : end;
  }
  if (text.startsWith('/*', start)) {
    const end = text.indexOf('*/', start + 2);
    return end < 0 ? text.length : end + 2;
  }
  return undefined;
}

function nextNonSpace(text: string, start: number): number {
  let index = start;
  while (index < text.length) {
    if (text[index]!.trim() === '') index++;
    else {
      const comment = commentEnd(text, index);
      if (comment === undefined) return index;
      index = comment;
    }
  }
  return index;
}

function member(
  text: string,
  start: number,
  end: number,
): { text: string; next: number } | undefined {
  if (end < 0 || text[nextNonSpace(text, end + 1)] === ':') return;
  const content = text.slice(start + 1, end);
  const colon = content.indexOf(':');
  if (colon < 0) return;
  const name = content.slice(0, colon).trim();
  if (!/^[A-Za-z_$]/.test(name) || !/^[\w$]+$/.test(name)) return;
  const value = content.slice(colon + 1).trimStart();
  if (!value) return { text: `${JSON.stringify(name)}:`, next: start + colon + 2 };
  // Слитая пара завершается разделителем поля. Иначе граница значения неоднозначна.
  if (![',', '}'].includes(text[nextNonSpace(text, end + 1)] ?? '')) return;
  let literal = false;
  try {
    const parsed: unknown = JSON.parse(value);
    literal = parsed === null || typeof parsed === 'boolean' || typeof parsed === 'number';
  } catch {
    /* Обычный текст остаётся строковым значением с исходным экранированием. */
  }
  return { text: `${JSON.stringify(name)}: ${literal ? value : `"${value}"`}`, next: end + 1 };
}

/**
 * Узкое правило из RAG: закрыть кавычку ключа либо разделить «key: value».
 * Только ожидаемое поле объекта, не элементы массива и не строковые значения.
 * Скобки контейнеров не добавляются: оборванный ответ остаётся оборванным.
 */
export function repairObjectKeys(text: string): string {
  const stack: string[] = [];
  let expectKey = false;
  let out = '';
  for (let index = 0; index < text.length;) {
    const char = text[index]!;
    const url = urlEnd(text, index);
    if (url !== undefined) {
      out += text.slice(index, url);
      index = url;
      expectKey = false;
      continue;
    }
    const comment = commentEnd(text, index);
    if (comment !== undefined) {
      out += text.slice(index, comment);
      index = comment;
      continue;
    }
    if (char === '"' || char === "'" || char === '“' || char === '”') {
      const end = quoteEnd(text, index);
      const fixed = expectKey && char === '"' ? member(text, index, end) : undefined;
      if (fixed) {
        out += fixed.text;
        index = fixed.next;
      } else {
        const next = end < 0 ? text.length : end + 1;
        out += text.slice(index, next);
        index = next;
      }
      expectKey = false;
      continue;
    }
    if (char === '{' || char === '[') {
      stack.push(char);
      expectKey = char === '{';
    } else if (char === '}' || char === ']') {
      stack.pop();
      expectKey = false;
    } else if (char === ',') expectKey = stack.at(-1) === '{';
    else if (char.trim()) expectKey = false;
    out += char;
    index++;
  }
  return out;
}
