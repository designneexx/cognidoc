import { extractCalls, type RawCall } from './extract';
import type { CorpusPage } from '../corpus/types';
import type { CallRoot } from './types';

/**
 * Откуда начинать трассу.
 *
 * Вопрос «что будет при нажатии на кнопку Спросить» указывает не на функцию,
 * а на событие. Поэтому корень ищется так: в отобранных страницах берутся
 * подписки `onClick={handleSubmit}`, и обработчик, чьё имя ближе всего к словам
 * вопроса, становится началом. Если обработчика нет — берутся экспортируемые
 * функции верхнего уровня самой релевантной страницы.
 *
 * Решение принимает код по фактам из AST, а не модель: имя обработчика
 * и строка подписки — это то, что можно показать и проверить.
 */

/** Сколько корней показывать: несколько одновременных входов путают трассу. */
const MAX_ROOTS = 2;

/** Слова вопроса, указывающие на событие, а не на функцию. */
const EVENT_WORDS = ['нажат', 'клик', 'кнопк', 'click', 'submit', 'отправ', 'форму'];

/** Насколько имя подходит к вопросу: по совпадению основ слов. */
function stem(word: string): string {
  return word.toLowerCase().slice(0, 5);
}

function relevance(name: string, question: string): number {
  const words = question
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word.length >= 3)
    .map(stem);
  const target = stem(name);

  return words.filter((word) => target.startsWith(word) || word.startsWith(target)).length;
}

/** Подписки на события с обработчиками: кандидаты в корни. */
function handlerRoots(page: CorpusPage, read: (relPath: string) => string | undefined): CallRoot[] {
  const text = read(page.path);
  if (!text) return [];

  const { functions } = extractCalls(page.path, text);
  const declared = new Set(functions.map((fn) => fn.name));
  const roots: CallRoot[] = [];

  for (const fn of functions) {
    for (const call of fn.calls) {
      if (call.kind !== 'event-handler') continue;
      if (!declared.has(call.name)) continue;

      roots.push({ relPath: page.path, name: call.name });
    }
  }

  return roots;
}

/** Есть ли в вопросе слово про событие. */
function asksAboutEvent(question: string): boolean {
  const lower = question.toLowerCase();

  return EVENT_WORDS.some((word) => lower.includes(word));
}

/**
 * Корни трассы по вопросу и отобранному материалу.
 *
 * `pages` уже упорядочены поиском: первая — самая релевантная. Порядок важен:
 * при равенстве имён выигрывает тот, что ближе к началу.
 */
export function resolveCallRoots(
  question: string,
  pages: CorpusPage[],
  read: (relPath: string) => string | undefined,
): CallRoot[] {
  const candidates: { root: CallRoot; score: number; order: number }[] = [];

  pages.slice(0, 8).forEach((page, order) => {
    for (const root of handlerRoots(page, read)) {
      const name = root.name ?? '';
      candidates.push({ root, score: relevance(name, question) + (asksAboutEvent(question) ? 1 : 0), order });
    }
  });

  if (candidates.length > 0) {
    return candidates
      .sort((left, right) => right.score - left.score || left.order - right.order)
      .slice(0, MAX_ROOTS)
      .map((item) => item.root);
  }

  // Обработчиков не нашлось: начинаем с первой страницы, её функций верхнего уровня.
  const first = pages[0];
  if (!first) return [];

  const text = read(first.path);
  if (!text) return [];

  const { functions } = extractCalls(first.path, text);
  return functions.slice(0, 1).map((fn) => ({ relPath: first.path, name: fn.name }));
}

/** Все вызовы файла без разделения на функции: для отчёта о неразрешённом. */
export function allCalls(relPath: string, text: string): RawCall[] {
  return extractCalls(relPath, text).functions.flatMap((fn) => fn.calls);
}
