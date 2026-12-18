import { isTestPath } from '../corpus/load';
import type { CorpusPage } from '../corpus/types';
import { exactTermsOf, keysOfText } from './lexical-tokens';

export { stemsOf } from './lexical-tokens';

/**
 * Детерминированный отбор по словам, путям и именам сущностей без вызовов LLM.
 * В исследовании без векторов research/discovery дополняет его выбором путей
 * из компактного каталога и несколькими поисковыми формулировками.
 */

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
  const exact = exactTermsOf(question);

  return pages
    .map((page) => {
      const names = [...page.nodes.map((node) => node.name), page.title];
      const named =
        page.kind === 'page' &&
        names.some(
          (name) => name.length >= 3 && /^[a-z]/i.test(name) && exact.has(name.toLowerCase()),
        );
      const score = scoreOf(page, needles) + (named ? 12 : 0);

      return { page, score: isTestPath(page.path) ? score * TEST_WEIGHT : score };
    })
    .filter((item) => item.score > 0)
    .sort((left, right) => right.score - left.score);
}
