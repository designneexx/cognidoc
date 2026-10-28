import type { CorpusPage } from '../corpus';

/**
 * Запасной отбор страниц: совпадение слов вопроса с текстом страницы.
 *
 * Он слабее маршрутизатора — русская морфология без стеммера теряет
 * «выдумывание» против «выдумки» — и потому не основной. Нужен он там, где
 * основной недоступен: модель не ответила, вернула мусор или назвала
 * несуществующие страницы. Молчание вместо ответа хуже неточного ответа.
 */

/** Разбиение по не-буквам: \w в JS не знает кириллицы, поэтому класс явный. */
const NON_WORD = /[^\p{L}\p{N}]+/u;

const MIN_WORD_LENGTH = 4;
const TITLE_WEIGHT = 5;

function wordsOf(text: string): string[] {
  return text
    .toLowerCase()
    .split(NON_WORD)
    .filter((word) => word.length >= MIN_WORD_LENGTH);
}

function countOccurrences(haystack: string[], needle: string): number {
  return haystack.filter((word) => word.startsWith(needle) || needle.startsWith(word)).length;
}

function scorePage(page: CorpusPage, needles: string[]): number {
  const body = wordsOf(page.text);
  const heading = wordsOf(`${page.path} ${page.title}`);

  return needles.reduce(
    (total, needle) =>
      total + countOccurrences(body, needle) + TITLE_WEIGHT * countOccurrences(heading, needle),
    0,
  );
}

export function lexicalSelect(
  question: string,
  pages: CorpusPage[],
  limit: number,
): CorpusPage[] {
  const needles = wordsOf(question);
  if (needles.length === 0) return pages.slice(0, limit);

  return pages
    .map((page) => ({ page, score: scorePage(page, needles) }))
    .filter((item) => item.score > 0)
    .sort((left, right) => right.score - left.score)
    .slice(0, limit)
    .map((item) => item.page);
}
