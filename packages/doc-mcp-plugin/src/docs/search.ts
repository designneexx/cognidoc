import type { DocIndex, NodeEntry } from './load';
import type { DocPage } from './types';

/**
 * Поиск по документации: совпадение по именам сущностей, назначению и описаниям.
 *
 * Это не семантический поиск и не претендует на него. Задача скромнее и важнее:
 * по запросу «кто читает конфиг» найти ту часть, которая об этом говорит, когда
 * имя файла техническое и в запросе не встречается. Стемминга нет — русская
 * морфология здесь проигрывает, — поэтому слова сравниваются по префиксу, а
 * имя сущности весит больше, чем упоминание в прозе.
 */

const NAME_WEIGHT = 10;
const CAPABILITY_WEIGHT = 12;
const PATH_WEIGHT = 6;
const PURPOSE_WEIGHT = 3;
const DESCRIPTION_WEIGHT = 1;
const MIN_WORD_LENGTH = 3;

const NON_WORD = /[^\p{L}\p{N}]+/u;

export type SearchHit = {
  kind: 'page' | 'node';
  score: number;
  pagePath: string;
  entry?: NodeEntry;
  page?: DocPage;
};

/**
 * Слова запроса: нижний регистр, без коротких обрывков.
 * Экспортируется, потому что сравнение по словам нужно не только индексу
 * поиска, но и отбору возможностей — второй реализации быть не должно.
 */
export function wordsOf(text: string): string[] {
  return text
    .toLowerCase()
    .split(NON_WORD)
    .filter((word) => word.length >= MIN_WORD_LENGTH);
}

/**
 * Совпадение слов по общей основе.
 *
 * Русская морфология — главная слабость лексики: «пользователю» и «пользователя»
 * различаются окончанием, и префиксное сравнение в одну сторону не находит ни
 * одно из них по другому, хотя это одно слово. Поэтому слова сравниваются по
 * общей основе: общий префикс от шести символов считается тем же словом
 * («пользовател», «проверк», «кэширов»).
 *
 * Шесть — не случайное число: на пяти в основу попадают разные слова
 * («слова» и «словарь» делят ровно пять), на семи теряются короткие формы
 * («кэш» и «кэша» дают четыре). Служебные слова дополнительно отсеиваются
 * списком выше, чтобы основа не склеивала их с содержательными.
 */
const STEM_LENGTH = 6;

function matches(haystack: string, needle: string): boolean {
  if (haystack === needle) return true;
  // Короткий запрос сравнивается по границе: три буквы — ещё не тема.
  if (needle.length < 4) return false;
  if (haystack.startsWith(needle)) return true;

  return commonPrefix(haystack, needle) >= STEM_LENGTH;
}

function commonPrefix(left: string, right: string): number {
  const limit = Math.min(left.length, right.length);
  let index = 0;

  while (index < limit && left[index] === right[index]) index++;

  return index;
}

/**
 * Служебные слова вопроса.
 *
 * Они встречаются в любом описании и ничего не говорят о теме: «слова» есть
 * в «словаре», «нет» — почти в каждом тексте. Без этого списка запрос
 * из пяти бессмысленных слов даёт пять попаданий, и навигация выглядит
 * работающей там, где она молчит.
 */
const NOISE_WORDS = new Set([
  'этот',
  'этой',
  'этом',
  'этого',
  'котор',
  'котора',
  'которы',
  'какой',
  'какая',
  'какие',
  'чтобы',
  'также',
  'можно',
  'нужно',
  'надо',
  'было',
  'будет',
  'если',
  'чему',
  'чем',
  'где',
  'когда',
  'просто',
  'иные',
  'иной',
  'слова',
  'слово',
  'нет',
  'есть',
  'быть',
  'весь',
  'всех',
  'все',
  'них',
  'оно',
  'она',
  'они',
]);

function needlesOf(query: string): string[] {
  return wordsOf(query).filter((word) => !NOISE_WORDS.has(word));
}

/** Сколько слов запроса подтвердилось в тексте: по одному на слово, не больше. */
function matchedWords(words: string[], needles: string[]): number {
  return needles.filter((needle) => words.some((word) => matches(word, needle))).length;
}

function scoreWords(words: string[], needles: string[]): number {
  return matchedWords(words, needles);
}

/**
 * Сколько слов запроса должно подтвердиться.
 *
 * Одного совпадения мало: запрос из четырёх слов, где нашлось одно, — это
 * совпадение букв, а не ответ. Для двух слов и короче требуется всё, что есть:
 * в коротком запросе другого слова просто нет.
 */
function requiredRatio(total: number): number {
  if (total <= 2) return 1;
  if (total <= 4) return 0.5;

  return 0.34;
}

/**
 * Все слова, по которым сравнивается сущность.
 *
 * Собираются один раз на сущность, а не по полям: порог покрытия считается
 * по объединению, иначе имя могло бы подтвердить одно слово, а описание
 * остаться пустым — и запрос считался бы покрытым наполовину при одном
 * реальном совпадении.
 */
function nodeWords(entry: NodeEntry): string[] {
  const node = entry.node;

  return wordsOf(
    [
      node.name,
      (node.capabilities ?? []).join(' '),
      node.description,
      node.detail ?? '',
      (node.tags ?? []).join(' '),
    ].join(' '),
  );
}

function pageWords(page: DocPage): string[] {
  return wordsOf(
    [
      page.relPath,
      (page.groups ?? []).join(' '),
      page.title ?? '',
      page.purpose,
      (page.responsibilities ?? []).join(' '),
    ].join(' '),
  );
}

function scoreNode(entry: NodeEntry, needles: string[]): number {
  const node = entry.node;

  return (
    NAME_WEIGHT * scoreWords(wordsOf(node.name), needles) +
    /**
     * Возможность весит больше имени, и это не произвол: имя техническое
     * и в вопросе обычно не встречается («где управление бюджетом» просит
     * `Budget`, а не слово «budget»). Возможность сформулирована на языке
     * предметной области, и по ней вопрос находится.
     */
    CAPABILITY_WEIGHT * scoreWords(wordsOf((node.capabilities ?? []).join(' ')), needles) +
    PURPOSE_WEIGHT * scoreWords(wordsOf(node.description), needles) +
    DESCRIPTION_WEIGHT * scoreWords(wordsOf(node.detail ?? ''), needles)
  );
}

function scorePage(page: DocPage, needles: string[]): number {
  return (
    PATH_WEIGHT * scoreWords(wordsOf(page.relPath), needles) +
    CAPABILITY_WEIGHT * scoreWords(wordsOf((page.groups ?? []).join(' ')), needles) +
    PURPOSE_WEIGHT * scoreWords(wordsOf(`${page.title ?? ''} ${page.purpose}`), needles) +
    DESCRIPTION_WEIGHT * scoreWords(wordsOf((page.responsibilities ?? []).join(' ')), needles)
  );
}

export function search(index: DocIndex, query: string, limit: number): SearchHit[] {
  const needles = needlesOf(query);
  if (needles.length === 0) return [];

  const needed = Math.ceil(needles.length * requiredRatio(needles.length));
  const hits: SearchHit[] = [];

  for (const entry of index.nodes) {
    if (matchedWords(nodeWords(entry), needles) < needed) continue;

    const score = scoreNode(entry, needles);
    if (score > 0) hits.push({ kind: 'node', score, pagePath: entry.pagePath, entry });
  }

  for (const page of index.pages) {
    if (matchedWords(pageWords(page), needles) < needed) continue;

    const score = scorePage(page, needles);
    if (score > 0) hits.push({ kind: 'page', score, pagePath: page.relPath, page });
  }

  return hits.sort((left, right) => right.score - left.score).slice(0, limit);
}

/**
 * Точное разрешение сущности по имени.
 *
 * Имён-дублей в корпусе 62, поэтому «найди `build`» без уточнения — вопрос без
 * ответа. Если файл не задан, возвращаются все совпадения: пусть вызывающий
 * решает, а не сервер угадывает за него и молча берёт первое.
 */
export function resolveNode(index: DocIndex, name: string, relPath?: string): NodeEntry[] {
  const entries = index.nodesByName.get(name) ?? [];
  if (!relPath) return entries;

  return entries.filter((entry) => entry.node.relPath === relPath || entry.pagePath === relPath);
}
