import type { CorpusPage } from '../corpus/types';
import type { ChatPlan } from '../schemas/chat';

/**
 * Состояние одного разговора.
 *
 * Накопленное, а не производное: вопрос, разложенный на запросы, найденные
 * единицы с весом, что уже искали и сколько это стоило. Второй круг ищет
 * не заново, а по тем же данным плюс то, чего не хватило, — поэтому состояние
 * обязано пережить круг, а не считаться из вопроса каждый раз.
 */

export type Candidate = { page: CorpusPage; score: number };

export type ChatState = {
  /** Вопрос как его задал человек: он уходит в ответ дословно. */
  readonly question: string;
  /** Вопрос после сжатия, если он был длиннее окна. По нему идёт поиск. */
  readonly ask: string;
  readonly normalised: boolean;
  plan: ChatPlan | undefined;
  readonly candidates: Map<string, Candidate>;
  /** Запросы, которые уже прогоняли: повтор не приносит нового. */
  readonly triedQueries: Set<string>;
  /**
   * Единицы, названные в самом вопросе (`Bench.run`), — их видит каждый раздел.
   *
   * Раздел получает свой набор из пяти единиц, и названная в вопросе часть
   * вытеснялась попаданиями по словам раздела. Ответ в результате говорил
   * «исходник недоступен» о файле, который был разобран двумя разделами выше.
   */
  readonly pinned: Set<string>;
  rounds: number;
  calls: number;
  chars: number;
  /** Сколько единиц допускается в материал одного раздела. Ставит вызывающий. */
  maxSectionPages: number;
};

export function createState(params: {
  question: string;
  ask: string;
  normalised: boolean;
  maxSectionPages: number;
}): ChatState {
  return {
    question: params.question,
    ask: params.ask,
    normalised: params.normalised,
    plan: undefined,
    candidates: new Map(),
    triedQueries: new Set(),
    pinned: new Set(),
    rounds: 0,
    calls: 0,
    chars: 0,
    maxSectionPages: params.maxSectionPages,
  };
}

/**
 * Добавляет единицу в материал.
 *
 * Вес берётся максимальный из встреченных: единица, найденная по трём
 * запросам сразу, относится к вопросу сильнее, чем найденная по одному.
 * Сами запросы при этом не теряются — это видно в `hits`.
 */
export function takePage(state: ChatState, page: CorpusPage, score: number): void {
  const existing = state.candidates.get(page.path);

  if (existing && existing.score >= score) return;

  state.candidates.set(page.path, { page, score });
}

/** Закрепляет единицу за всеми разделами: её назвали в вопросе, а не в разделе. */
export function pinPage(state: ChatState, path: string): void {
  state.pinned.add(path);
}

/** Материал по убыванию веса: порядок в контексте — это порядок важности. */
export function materialPages(state: ChatState): CorpusPage[] {
  return [...state.candidates.values()]
    .sort((left, right) => right.score - left.score)
    .map((item) => item.page);
}

/** Сколько знаков займёт материал целиком: по нему решается форма ответа. */
export function materialChars(pages: CorpusPage[]): number {
  return pages.reduce((total, page) => total + page.text.length, 0);
}

/** Учёт стоимости: одно обращение к модели и его контекст. */
export function account(state: ChatState, messages: { content: string }[]): void {
  state.calls += 1;
  state.chars += messages.reduce((total, message) => total + message.content.length, 0);
}
