/** Разбиение по не-буквам: \w в JS не знает кириллицы, поэтому класс явный. */
const NON_WORD = /[^\p{L}\p{N}]+/u;

const MIN_WORD_LENGTH = 4;

/**
 * Короткие технические слова, которые порог длины отбрасывал бы.
 *
 * Вопрос «как запустить CLI» состоит из одного осмысленного слова, и именно
 * его отсекало: длина порога — 4, а `cli`, `api`, `rag`, `env` короче.
 * Разрешать все трёхбуквенные подряд нельзя — тогда в иглу попадут «как»,
 * «что», «где», и совпадения пойдут на пустом месте. Поэтому список явный:
 * сюда попадает техника, а не служебные слова.
 */
const SHORT_TERMS = new Set([
  'api',
  'cli',
  'css',
  'env',
  'git',
  'http',
  'jsx',
  'llm',
  'mcp',
  'npm',
  'rag',
  'sse',
  'tsx',
  'url',
  'ui',
  'xml',
]);

/**
 * Сравнение русских слов по префиксу, а не по целой основе.
 *
 * Стеммер грубый: «запустить» даёт `запус`, «запускать» — `запуска`, «запуск»
 * остаётся `запуск`. По совпадению целых основ вопрос про запуск не находил
 * ни одной страницы, хотя нужная страница усеяна этим словом. Пять символов
 * помогает свести словоформы; технические имена сравниваются полностью.
 */
const PREFIX_LENGTH = 5;

/** Основа: отрубаем окончание, чтобы падежи и виды не разводили слова. */
const ENDINGS = [
  'иями',
  'ями',
  'ами',
  'ого',
  'ему',
  'ому',
  'ыми',
  'ими',
  'ать',
  'ять',
  'ить',
  'еть',
  'ует',
  'ает',
  'ией',
  'ия',
  'ие',
  'ый',
  'ий',
  'ой',
  'ая',
  'ое',
  'ые',
  'ам',
  'ем',
  'ом',
  'ах',
  'ях',
  'ов',
  'ев',
  'ей',
  'ут',
  'ют',
  'ит',
  'ет',
  'а',
  'я',
  'о',
  'е',
  'ы',
  'и',
  'у',
  'ю',
  'ь',
];

function stem(word: string): string {
  for (const ending of ENDINGS) {
    if (word.length - ending.length >= 4 && word.endsWith(ending)) {
      return word.slice(0, word.length - ending.length);
    }
  }

  return word;
}

/** camelCase, PascalCase и HTTPServer дают части, сохраняя полное имя. */
function identifierParts(word: string): string[] {
  const parts: string[] = [];
  let start = 0;
  for (let at = 1; at < word.length; at++) {
    const previous = word[at - 1]!;
    const current = word[at]!;
    const next = word[at + 1] ?? '';
    const lower = (char: string) => char >= 'a' && char <= 'z';
    const upper = (char: string) => char >= 'A' && char <= 'Z';
    if (!upper(current) || !(lower(previous) || (upper(previous) && lower(next)))) continue;
    parts.push(word.slice(start, at));
    start = at;
  }
  return start ? [word, ...parts, word.slice(start)] : [word];
}

export function stemsOf(text: string): string[] {
  return text
    .split(NON_WORD)
    .flatMap(identifierParts)
    .map((word) => word.toLowerCase())
    .filter((word) => word.length >= MIN_WORD_LENGTH || SHORT_TERMS.has(word))
    .map(stem);
}

/**
 * Ключ русского слова: первые пять символов основы.
 *
 * Считать по целой основе значило требовать совпадения словоформы, которого
 * в русском тексте почти никогда нет. Ключ одинаков для «запустить»,
 * «запускать» и «запуск», но различен для «запуск» и «запись».
 */
function keyOf(stemValue: string): string {
  // Английские идентификаторы нельзя склеивать по первым пяти буквам:
  // createWiki и createIndex — разные сущности.
  const cyrillic = [...stemValue].some((char) => char >= 'а' && char <= 'я');
  return cyrillic && stemValue.length > PREFIX_LENGTH
    ? stemValue.slice(0, PREFIX_LENGTH)
    : stemValue;
}

/** Ключи для словоформ и частей технических имён. */
export function keysOfText(text: string): string[] {
  return stemsOf(text).map(keyOf);
}

/** Полные слова запроса нужны отдельно от частей составных имён. */
export function exactTermsOf(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .split(NON_WORD)
      .filter((word) => word.length >= 3),
  );
}
