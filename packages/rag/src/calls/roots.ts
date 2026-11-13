import type { CorpusPage } from '../corpus/types';
import type { CallRoot } from './fromDocs';

/**
 * Откуда начинать трассу — по документации.
 *
 * Вопрос «что будет при нажатии на кнопку Спросить» указывает на событие.
 * Событий в документации нет: локальные обработчики не описывались. Поэтому
 * корень выбирается из того, что описано: сущность страницы, чьё имя или
 * подпись ближе всего к словам вопроса.
 *
 * Порядок предпочтений:
 * 1. Названная в вопросе сущность — если имя или подпись совпали.
 * 2. Самая связанная сущность первой отобранной страницы: у неё есть
 *    зависимости, и дерево от неё вырастет.
 * 3. Любая исполняемая сущность первой страницы — на случай, когда связей нет.
 *
 * Решение принимает код по фактам из документации: имя, подпись, число связей.
 */

/** Сколько страниц смотреть: дальше начинается шум. */
const PAGE_LIMIT = 6;

/** Насколько сущность подходит к вопросу: по совпадению основ слов. */
function stem(word: string): string {
  return word.toLowerCase().slice(0, 5);
}

function relevance(name: string, label: string | undefined, question: string): number {
  const words = question
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word.length >= 3)
    .map(stem);

  const targets = [stem(name), ...(label ? label.split(/\s+/).map(stem) : [])];

  return words.filter((word) => targets.some((target) => target.startsWith(word))).length;
}

const EXECUTABLE = new Set(['функция', 'метод', 'компонент', 'хук', 'класс']);

function rootsForPage(page: CorpusPage, question: string): CallRoot[] {
  const scored = (page.nodes ?? [])
    .filter((node) => node.dependencies && node.dependencies.length > 0)
    .map((node) => ({
      node,
      score: relevance(node.name, node.label, question),
      deps: node.dependencies?.length ?? 0,
    }))
    .sort((left, right) => right.score - left.score || right.deps - left.deps);

  const best = scored[0];
  if (best) return [{ relPath: page.path, name: best.node.name }];

  // Связей нет: берём первую исполняемую сущность — дерево из неё будет
  // коротким, но это честнее пустоты.
  const executable = (page.nodes ?? []).find((node) => EXECUTABLE.has(node.kind));
  return executable ? [{ relPath: page.path, name: executable.name }] : [];
}

/**
 * Корни трассы по вопросу и отобранному материалу.
 *
 * `pages` уже упорядочены поиском: первая — самая релевантная. Поэтому корни
 * берутся с первых страниц, а не со всего корпуса: трасса от случайной
 * страницы отвечает не на заданный вопрос.
 */
export function resolveCallRoots(question: string, pages: CorpusPage[]): CallRoot[] {
  for (const page of pages.slice(0, PAGE_LIMIT)) {
    const roots = rootsForPage(page, question);
    if (roots.length > 0) return roots;
  }

  return [];
}
