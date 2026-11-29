import { isTestPath } from '../corpus/load';
import type { CorpusPage } from '../corpus/types';

/**
 * Отбор по словам — основной путь для быстрого режима.
 *
 * Прежде отбор начинался с вызова модели по всему корпусу: маршрутизатору
 * отдавали `renderPageNodesDetails` всех страниц, это 1.96 млн знаков на
 * каждый вопрос. В окно оно не влезало, модель отвечала мусором или
 * падала, и дальше шёл запасной путь — то есть дорогой шаг был чистой
 * потерей. Здесь сначала считается бесплатно, и модель зовётся только
 * тогда, когда бесплатный отбор дал пусто.
 *
 * Слабость лексики — морфология: «выдумывание» и «выдумка» не совпадут по
 * префиксу. Поэтому сравнение идёт по основе слова, а не по слову целиком,
 * и вес получают не только тексты, но и возможности с тегами — они написаны
 * моделью в нормальной форме и перефразированный вопрос ловят лучше.
 */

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
 * Сравнение по префиксу, а не по целой основе.
 *
 * Стеммер грубый: «запустить» даёт `запус`, «запускать» — `запуска`, «запуск»
 * остаётся `запуск`. По совпадению целых основ вопрос про запуск не находил
 * ни одной страницы, хотя нужная страница усеяна этим словом. Пять символов
 * хватает, чтобы свести словоформы, и мало, чтобы свести разные слова.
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

export function stemsOf(text: string): string[] {
  return text
    .toLowerCase()
    .split(NON_WORD)
    .filter((word) => word.length >= MIN_WORD_LENGTH || SHORT_TERMS.has(word))
    .map(stem);
}

/**
 * Ключ сравнения: первые пять символов основы.
 *
 * Считать по целой основе значило требовать совпадения словоформы, которого
 * в русском тексте почти никогда нет. Ключ одинаков для «запустить»,
 * «запускать» и «запуск», но различен для «запуск» и «запись».
 */
function keyOf(stemValue: string): string {
  return stemValue.length > PREFIX_LENGTH ? stemValue.slice(0, PREFIX_LENGTH) : stemValue;
}

/**
 * Основы полного текста единицы, посчитанные один раз.
 *
 * Текст страницы — единственное поле, где действительно написано, что делает
 * часть: «запускает генерацию», «публикует документацию». Без него вопрос
 * о запуске находил только файлы, в чьём ПУТИ есть подходящее слово, то есть
 * почти никогда. Кэш обязателен: пересчитывать основы всего корпуса на каждый
 * вопрос — это десятки тысяч слов впустую.
 */
const textKeys = new WeakMap<CorpusPage, string[]>();

/** Основы текста объявленного файла: считается один раз, как и тело единицы. */
const declaredTextKeys = new WeakMap<CorpusPage, string[]>();

/**
 * Поля для сравнения, отдельно по виду единицы.
 *
 * Разделение обязательно, а не аккуратности ради. У возможности путь, имя
 * и подпись — одна и та же строка («возможность: управление вызовами
 * языковой модели»), и общий список полей считал её трижды: шесть основ
 * по три поля. Возможности с длинными именами обходили конкретные файлы
 * не потому, что были ближе к вопросу, а потому, что были длиннее названы.
 */
type Field = { weight: number; keys: (page: CorpusPage) => string[] };

function keysOfText(text: string): string[] {
  return stemsOf(text).map(keyOf);
}

function bodyKeys(page: CorpusPage): string[] {
  const cached = textKeys.get(page);
  if (cached) return cached;

  const keys = keysOfText(page.text);
  textKeys.set(page, keys);

  return keys;
}

/**
 * Что индексируется как текст файла: тот же список, что у индекса, — объявления
 * зависимостей и сборки. Здесь он повторён намеренно: у лексики свой отбор, и
 * подмешивать в него `raw` любого файла значило бы искать по коду.
 */
function isDeclared(relPath: string): boolean {
  const name = relPath.split('/').pop() ?? '';

  return (
    name === 'package.json' ||
    name.endsWith('.config.ts') ||
    name.endsWith('.config.js') ||
    name.endsWith('.config.mjs') ||
    name === 'Dockerfile' ||
    name === 'docker-compose.yml' ||
    name === 'docker-compose.yaml'
  );
}

function declaredKeys(page: CorpusPage): string[] {
  const cached = declaredTextKeys.get(page);
  if (cached) return cached;

  const raw = page.raw?.trim();
  const keys = raw && isDeclared(page.path) ? keysOfText(raw) : [];
  declaredTextKeys.set(page, keys);

  return keys;
}

const PAGE_FIELDS: Field[] = [
  { weight: 6, keys: (page) => keysOfText(page.path) },
  { weight: 5, keys: (page) => page.capabilities.flatMap(keysOfText) },
  { weight: 4, keys: (page) => keysOfText(page.title) },
  { weight: 3, keys: (page) => page.nodes.flatMap((node) => keysOfText(node.name)) },
  {
    weight: 2,
    keys: (page) => page.nodes.flatMap((node) => (node.tags ?? []).flatMap(keysOfText)),
  },
  { weight: 1, keys: (page) => keysOfText(page.summary) },
  /**
   * Тело единицы — самый слабый вес и по делу: совпадение в описании говорит,
   * что часть ВОЗМОЖНО про это, а совпадение в пути и названии — что она
   * именно про это. Но без тела вопрос «как запустить» не находил ничего:
   * слово «запуск» живёт в назначении файла, а не в его имени.
   */
  { weight: 1, keys: bodyKeys },
  /**
   * Текст объявленного файла — отдельное поле с весом ниже пути, но выше
   * описания: вопрос «какой командой запустить» адресован строке в манифесте,
   * а не прозе о нём. Только для файлов, которые действительно объявляют
   * сборку: у остальных `raw` — исходник кода, и его слова — шум.
   */
  { weight: 3, keys: declaredKeys },
];

/** У возможности есть только имя и признак объединения: больше о ней ничего не сказано. */
const CATEGORY_FIELDS: Field[] = [
  { weight: 8, keys: (page) => keysOfText(page.title) },
  { weight: 2, keys: (page) => keysOfText(page.summary) },
  { weight: 1, keys: bodyKeys },
];

const OVERVIEW_FIELDS: Field[] = [
  { weight: 3, keys: (page) => keysOfText(page.title) },
  { weight: 2, keys: (page) => keysOfText(page.summary) },
  { weight: 1, keys: bodyKeys },
];

const FIELDS: Record<CorpusPage['kind'], Field[]> = {
  page: PAGE_FIELDS,
  category: CATEGORY_FIELDS,
  overview: OVERVIEW_FIELDS,
};

/**
 * Потолок совпадений на поле: попадание в тему подтверждается один раз,
 * и ещё десять слов оттуда же не делают единицу в десять раз важнее.
 */
const HITS_PER_FIELD = 3;

export type Scored = { page: CorpusPage; score: number };

function scoreOf(page: CorpusPage, needles: Set<string>): number {
  return FIELDS[page.kind].reduce((total, field) => {
    const hits = new Set(field.keys(page).filter((item) => needles.has(item)));

    return total + Math.min(hits.size, HITS_PER_FIELD) * field.weight;
  }, 0);
}

/**
 * Вес тестовой страницы ниже исходной.
 *
 * Тест называет проверяемый модуль и повторяет его слова, поэтому на вопросе
 * о самом модуле он мог встать выше него. Найти тест это не мешает — он
 * по-прежнему участвует и приходит связью, — но материал начинается с кода.
 */
const TEST_WEIGHT = 0.7;

export function lexicalScores(question: string, pages: CorpusPage[]): Scored[] {
  const needles = new Set(keysOfText(question));
  if (needles.size === 0) return [];

  return pages
    .map((page) => {
      const score = scoreOf(page, needles);

      return { page, score: isTestPath(page.path) ? score * TEST_WEIGHT : score };
    })
    .filter((item) => item.score > 0)
    .sort((left, right) => right.score - left.score);
}

/** Сколько единиц каждого вида брать: размер ответа распределяется, а не отдаётся одному виду. */
export type Quota = Record<CorpusPage['kind'], number>;

/**
 * Урезает отобранное по квоте вида.
 *
 * Общий список по релевантности не годится: возможностей 57, страниц 133,
 * и на вопрос, где совпало по смыслу, возможности занимают всю выборку.
 * Тогда ответчик получает только сводки назначения и ни одного конкретного
 * места в коде — а спрашивают в равной мере и о том, и о другом.
 */
export function applyQuota(scored: Scored[], quota: Quota): CorpusPage[] {
  const taken: Record<CorpusPage['kind'], number> = { overview: 0, category: 0, page: 0 };
  const result: CorpusPage[] = [];

  for (const item of scored) {
    if (taken[item.page.kind] >= quota[item.page.kind]) continue;

    taken[item.page.kind]++;
    result.push(item.page);
  }

  return result;
}
