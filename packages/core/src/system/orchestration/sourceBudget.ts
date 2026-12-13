import { contextInputTokens, estimateContextTokens } from '@cognidoc/contracts';

type Piece = { label: string; text: string };

/** Источник целиком проходит по частям; даже одна длинная строка не обходит бюджет. */
export function fitSourcePieces(pieces: Piece[], contextTokens: number): Piece[] {
  if (!contextTokens) return pieces;
  const limit = Math.max(128, Math.floor(contextInputTokens(contextTokens) / 3));
  return pieces.flatMap((piece) => {
    if (estimateContextTokens(piece.text) <= limit) return [piece];
    const parts = splitLines(piece.text, limit);
    return parts.map((text, index) => ({
      label: `${piece.label}; фрагмент ${index + 1}/${parts.length}`,
      text,
    }));
  });
}

function splitLines(text: string, limit: number): string[] {
  const result: string[] = [];
  let current = '';
  for (const line of text.split('\n')) {
    if (current && estimateContextTokens(`${current}\n${line}`) > limit) {
      result.push(current);
      current = '';
    }
    if (estimateContextTokens(line) <= limit) current += `${current ? '\n' : ''}${line}`;
    else {
      // Номер исходной строки повторяется для каждого фрагмента длинной строки.
      const divider = line.indexOf('| ');
      const prefix = divider >= 0 && divider < 12 ? line.slice(0, divider + 2) : '';
      let left = line.slice(prefix.length);
      while (left) {
        const count = fittingPrefix(left, prefix, limit);
        result.push(prefix + left.slice(0, count));
        left = left.slice(count);
      }
    }
  }
  if (current) result.push(current);
  return result;
}

function fittingPrefix(text: string, prefix: string, limit: number): number {
  let low = 1;
  let high = text.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (estimateContextTokens(prefix + text.slice(0, middle)) <= limit) low = middle;
    else high = middle - 1;
  }
  const last = text.charCodeAt(low - 1);
  return low > 1 && last >= 0xd800 && last <= 0xdbff ? low - 1 : low;
}
