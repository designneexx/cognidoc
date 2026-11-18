import type { CorpusPage } from '../corpus/types';
import type { CallRoot } from './fromDocs';

/**
 * Откуда начинать трассу — по документации.
 *
 * Вопрос «что будет при нажатии на кнопку Спросить» указывает на событие.
 * Событий в документации нет: локальные обработчики не описывались. Поэтому
 * корень выбирается из того, что описано: сущность, чьё имя или подпись
 * ближе всего к словам вопроса.
 *
 * Главная поправка — переход через границу. Когда он есть, корнем должен быть
 * его дальний предок, а не сам вызывающий: трасса от `runChat` начинается
 * в середине цепочки, и кнопка с компонентом в ней не появляются. Поэтому
 * сначала ищется узел, который шлёт запрос, а затем от него вверх по связям —
 * до тех пор, пока выше что-то есть. Верх цепочки и становится корнем.
 *
 * Всё это — факты из документации: переход уже проверен при генерации, связи
 * посчитаны там же. Здесь только выбор точки начала.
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

/** Слова вопроса, указывающие, что трасса начинается с интерфейса. */
const UI_WORDS = ['кнопк', 'фронт', 'нажат', 'клик', 'интерф', 'форм'];

/** Путь похож на клиентскую часть: там и живут обработчики кнопок. */
function isUiPath(relPath: string): boolean {
  const lowered = relPath.toLowerCase();

  return ['web', 'client', 'front', '.tsx'].some((marker) => lowered.includes(marker));
}

/** Узел шлёт запрос за пределы своего файла: с него трасса уходит в другой пакет. */
function leadsAcross(node: { dependencies?: { boundary?: unknown }[] }): boolean {
  return (node.dependencies ?? []).some((relation) => relation.boundary !== undefined);
}

type Placed = { relPath: string; name: string };

/**
 * Кто ссылается на узел — по всему корпусу, а не по одной странице.
 *
 * `AskWiki` вызывает `runChat` из другого файла, и связь между ними видна
 * только на уровне корпуса. Проверка в пределах страницы её не находила,
 * поэтому корнем оставался `runChat`.
 */
function usersIndex(pages: CorpusPage[]): Map<string, Placed[]> {
  const users = new Map<string, Placed[]>();

  for (const page of pages) {
    for (const node of page.nodes ?? []) {
      for (const relation of node.dependencies ?? []) {
        const key = `${relation.relPath}::${relation.name}`;
        users.set(key, [...(users.get(key) ?? []), { relPath: page.path, name: node.name }]);
      }
    }
  }

  return users;
}

/**
 * Верх цепочки, ведущей к переходу.
 *
 * Поднимаемся по ссылкам, пока есть кто-то выше. Цикл прерывается по
 * посещённым: взаимные вызовы в проекте встречаются, и без этого обход
 * не закончился бы.
 */
function topOf(start: Placed, users: Map<string, Placed[]>, preferUi = false): Placed {
  const visited = new Set<string>([`${start.relPath}::${start.name}`]);
  let current = start;

  for (;;) {
    const above = (users.get(`${current.relPath}::${current.name}`) ?? []).filter(
      (user) => !visited.has(`${user.relPath}::${user.name}`),
    );
    const next =
      (preferUi ? above.find((user) => isUiPath(user.relPath)) : undefined) ??
      (preferUi && isUiPath(current.relPath) ? undefined : above[0]);
    if (!next) return current;

    visited.add(`${next.relPath}::${next.name}`);
    current = next;
  }
}

/** Узлы, с которых начинается переход, и их положение. */
function acrossStarts(pages: CorpusPage[]): Placed[] {
  return pages
    .slice(0, PAGE_LIMIT * 3)
    .flatMap((page) =>
      (page.nodes ?? [])
        .filter((node) => leadsAcross(node))
        .map((node) => ({ relPath: page.path, name: node.name })),
    );
}

/**
 * Корень от перехода: верх цепочки, предпочтительно с интерфейсной страницы.
 *
 * Интерфейс важнее потому, что вопрос начинается с кнопки: корень от сервера
 * показал бы половину трассы — ту, где запрос уже принят.
 */
function rootFromBoundary(question: string, pages: CorpusPage[]): Placed[] {
  const users = usersIndex(pages);
  const wantsUi = UI_WORDS.some((word) => question.toLowerCase().includes(word));

  const tops = acrossStarts(pages).map((start) => topOf(start, users, wantsUi));
  const unique = new Map(tops.map((top) => [`${top.relPath}::${top.name}`, top]));

  const ranked = [...unique.values()].sort(
    (left, right) =>
      Number(wantsUi && isUiPath(right.relPath)) - Number(wantsUi && isUiPath(left.relPath)) ||
      relevance(right.name, undefined, question) - relevance(left.name, undefined, question),
  );

  return ranked.slice(0, 1);
}

/** Корень по словам вопроса: самая связанная сущность первых страниц. */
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
 * `pages` уже упорядочены поиском: первая — самая релевантная. Переход
 * сильнее слов вопроса: он говорит, что исполнение действительно уходит
 * в другой пакет. Если переходов нет, работает прежнее правило по словам.
 */
export function resolveCallRoots(question: string, pages: CorpusPage[]): CallRoot[] {
  const fromBoundary = rootFromBoundary(question, pages);
  if (fromBoundary.length > 0) return fromBoundary;

  for (const page of pages.slice(0, PAGE_LIMIT)) {
    const roots = rootsForPage(page, question);
    if (roots.length > 0) return roots;
  }

  return [];
}
