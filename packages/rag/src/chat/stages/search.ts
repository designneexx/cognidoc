import type { CorpusSource } from '../../corpus/load';
import { readingSource, sourceFragment } from '../../corpus/source';
import type { CorpusPage } from '../../corpus/types';
import { lexicalScores } from '../../retrieve/lexical';
import type { CorpusMap } from '../../retrieve/map';
import { rankWithContext } from '../../retrieve/rank';
import type { Emit, Hit } from '../events';
import { takePage, type ChatState } from '../state';

/**
 * Поиск по одному запросу — и отчёт о нём.
 *
 * Отчёт не украшение. Прежде на вопрос, ответа на который в корпусе нет,
 * система отвечала «в этой выборке нет подробностей», и понять, искала ли она
 * вообще, было нельзя. События `hits` и `reading` показывают, что просмотрено
 * и что прочитано, — и человек видит разницу между «не нашлось» и «не искали».
 *
 * Прямые попадания приходят из двух источников: семантический поиск по
 * векторам и отбор по словам. Оба нужны. Семантика находит перефразированное
 * («где хранится ключ» — страница про окружение), лексика — точные имена,
 * которых в эмбеддинге нет. Оценки у них разной природы, поэтому перед
 * объединением обе приводятся к одной шкале: любое прямое попадание весит
 * больше единицы, а связь — ровно единицу. Иначе сосед по графу вытеснил бы
 * точное совпадение.
 *
 * Связи добавляются к попаданию, но не вместо него: разбор должен находить
 * связь, которой по словам не видно, а не подменять прямое попадание
 * периферией.
 */

const RELATED_PER_HIT = 2;
const RELATED_WEIGHT = 1;
const HITS_PER_QUERY = 6;

/**
 * Сколько найденных кандидатов проходит через контекстное ранжирование.
 *
 * Шесть — это то, что уходит в материал; но отсечение до ранжирования теряло
 * нужное: на вопрос о запуске корневой манифест стоял пятым, а при вопросе
 * без уточнения — восьмым. Ранжирование по всем найденным (их до 240) стоило
 * бы сортировки на каждый запрос ради строк, до которых дело всё равно не
 * дойдёт; 24 — компромисс, проверенный на типовых вопросах.
 */
const RERANK_POOL = 24;

/**
 * Начало шкалы прямых попаданий.
 *
 * Единица — вес связи, поэтому прямая оценка начинается выше неё и доходит до
 * двух: семантика меряется сходством в [0, 1], лексика приводится делением на
 * собственный максимум. Обе шкалы становятся сравнимыми, а порядок внутри
 * каждого источника сохраняется.
 */
const DIRECT_BASE = 1;

function toHit(page: CorpusPage, score: number): Hit {
  return { path: page.path, score, kind: page.kind };
}

/** Адрес сущности, по которой нашёлся фрагмент: имя и участок в файле. */
export type SemanticEntity = {
  name: string;
  relPath: string;
  fromLine: number;
  toLine: number;
};

/**
 * Семантическое попадание: путь страницы корпуса и сходство.
 *
 * `entity` заполнен, когда вектор нашёлся по описанию сущности, а не страницы.
 * Такой фрагмент несёт точный участок файла — именно его терял прежний путь,
 * схлопывая всё в страницу и заставляя модель отвечать «тела нет».
 */
export type SemanticHit = { path: string; score: number; entity?: SemanticEntity };

/**
 * Семантический поиск. `undefined` — индекс недоступен, и вызывающий работает
 * на лексике. Исключение здесь означало бы отказ ответа из-за базы, а вопрос
 * к документации не обязан зависеть от её доступности.
 */
export type SemanticSearch = (query: string, limit: number) => Promise<SemanticHit[] | undefined>;

/**
 * Приведение семантического сходства к шкале прямых попаданий.
 *
 * Косинусное сходство приходит в диапазоне [−1, 1], отрицательные значения
 * означают противоположный смысл и к делу не относятся: они не должны
 * проходить порог вообще.
 */
function semanticWeight(similarity: number): number {
  return DIRECT_BASE + Math.min(1, Math.max(0, similarity));
}

/** Лексический вес: доля от лучшего совпадения, чтобы шкала не зависела от длины запроса. */
function lexicalWeight(score: number, best: number): number {
  return best > 0 ? DIRECT_BASE + Math.min(1, score / best) : 0;
}

/**
 * Объединение двух источников в один список прямых попаданий.
 *
 * По странице остаётся лучшая оценка: страница, найденная и по смыслу, и по
 * словам, относится к запросу сильнее, чем найденная одним способом.
 */
export function directHits(params: {
  query: string;
  pages: CorpusPage[];
  semantic: SemanticHit[];
}): { page: CorpusPage; score: number }[] {
  const byPath = new Map(params.pages.map((page) => [page.path, page]));
  const best = new Map<string, { page: CorpusPage; score: number }>();

  const keep = (page: CorpusPage, score: number): void => {
    const existing = best.get(page.path);
    if (!existing || existing.score < score) best.set(page.path, { page, score });
  };

  const lexical = lexicalScores(params.query, params.pages);
  const top = lexical[0]?.score ?? 0;

  for (const item of lexical) keep(item.page, lexicalWeight(item.score, top));

  for (const item of params.semantic) {
    // Сущность обрабатывается отдельно: у неё есть участок файла, и сводить
    // её к странице значит потерять то, ради чего она нашлась.
    if (item.entity) continue;

    const page = byPath.get(item.path);
    if (!page) continue;

    keep(page, semanticWeight(item.score));
  }

  return [...best.values()].sort((left, right) => right.score - left.score);
}

/** Потолок участка сущности: тело на сотни строк отвечает хуже своего начала. */
const MAX_ENTITY_CHARS = 12_000;

/**
 * Участки сущностей из семантической выдачи.
 *
 * Страницы может не быть среди прямых попаданий: вопрос был про метод, а
 * описание страницы слова метода не содержит. Тогда участок добавляется
 * как материал страницы — с пометкой исходника, а не вместо него.
 */
function addEntitySlices(params: {
  semantic: SemanticHit[];
  source: CorpusSource;
  state: ChatState;
  emit: Emit;
}): void {
  const byPath = new Map(params.source.pages.map((page) => [page.path, page]));

  for (const hit of params.semantic) {
    const entity = hit.entity;
    if (!entity) continue;

    const page = byPath.get(hit.path);
    if (!page || params.state.candidates.has(page.path)) continue;

    const text = params.source
      .slice(entity.relPath, entity.fromLine, entity.toLine)
      .slice(0, MAX_ENTITY_CHARS);
    if (text.trim().length === 0) continue;

    const sliced = sourceFragment(page, text);
    takePage(params.state, sliced, semanticWeight(hit.score) + 0.05);
    params.emit({
      type: 'reading',
      path: page.path,
      chars: text.length,
      truncated: text.length >= MAX_ENTITY_CHARS,
      source: readingSource(sliced),
    });
  }
}

/** Один запрос: попадания по смыслу и словам плюс их ближайшие связи. */
async function searchOnce(params: {
  query: string;
  source: CorpusSource;
  map: CorpusMap;
  state: ChatState;
  emit: Emit;
  semantic?: SemanticSearch;
}): Promise<CorpusPage[]> {
  let semantic: SemanticHit[] = [];

  if (params.semantic) {
    try {
      semantic = (await params.semantic(params.query, HITS_PER_QUERY)) ?? [];
    } catch (error) {
      /**
       * Индекс недоступен — не повод молчать: лексика уже работает, и ответ
       * будет. Причина уходит в stderr, потому что stdout у MCP занят
       * протоколом, а молчаливый откат скрыл бы сломанную базу.
       */
      process.stderr.write(
        `[вики] семантический поиск недоступен: ${error instanceof Error ? error.message : String(error)}\n`,
      );
    }
  }

  // Отсечение — только после ранжирования: иначе контекст видит первые шесть
  // и не может поднять нужное с седьмого места.
  const hits = directHits({ query: params.query, pages: params.source.pages, semantic });

  /**
   * Переупорядочивание с учётом контекста вопроса.
   *
   * Считается по пулу шире итоговой выдачи (`RERANK_POOL`), а не по первым
   * шести: нужная страница часто стоит седьмой-десятой и отсекалась до того,
   * как контекст успевал вмешаться. Пул — это те же найденные кандидаты, а не
   * новые: лексика и семантика уже отработали, здесь меняется только порядок.
   */
  const ranked = rankWithContext(hits.slice(0, RERANK_POOL), params.state.question).slice(
    0,
    HITS_PER_QUERY,
  );

  params.emit({
    type: 'hits',
    query: params.query,
    scanned: params.source.pages.length,
    hits: ranked.map((item) => toHit(item.page, item.score)),
  });

  params.state.triedQueries.add(params.query);

  const byPath = new Map(params.source.pages.map((page) => [page.path, page]));

  for (const hit of ranked) takePage(params.state, hit.page, hit.score);

  for (const hit of ranked) {
    for (const link of params.map.linksOf(hit.page.path).slice(0, RELATED_PER_HIT)) {
      const page = byPath.get(link.path);
      if (!page) continue;

      // Связь не должна перебить прямое попадание: у связанной единицы вес
      // меньше любого прямого, даже самого слабого.
      takePage(params.state, page, RELATED_WEIGHT);
    }
  }

  addEntitySlices({
    semantic,
    source: params.source,
    state: params.state,
    emit: params.emit,
  });

  return ranked.map((item) => item.page);
}

/** Прогон всех свежих запросов круга. */
export async function searchRound(params: {
  queries: string[];
  source: CorpusSource;
  map: CorpusMap;
  state: ChatState;
  emit: Emit;
  semantic?: SemanticSearch;
}): Promise<void> {
  if (params.queries.length === 0) return;

  params.emit({
    type: 'stage',
    stage: 'search',
    note: `Ищу: ${params.queries.join(' · ')}`,
  });
  params.emit({ type: 'queries', queries: params.queries });

  for (const query of params.queries) {
    await searchOnce({ ...params, query });
  }
}

/**
 * Добор по путям, которые назвала проверка достаточности.
 *
 * Это прямое попадание, а не поиск: путь уже проверен по корпусу, поэтому
 * вес максимальный. Отдельная функция нужна потому, что искать по названию
 * файла бессмысленно — семантика и лексика сравнивают назначение, а не адреса.
 */
export function addPaths(params: {
  paths: string[];
  source: CorpusSource;
  state: ChatState;
  emit: Emit;
}): void {
  const byPath = new Map(params.source.pages.map((page) => [page.path, page]));
  const added: Hit[] = [];

  for (const path of params.paths) {
    const page = byPath.get(path.trim());
    if (!page) continue;

    takePage(params.state, page, Number.MAX_SAFE_INTEGER);
    added.push(toHit(page, 0));
  }

  if (added.length > 0) {
    params.emit({
      type: 'hits',
      query: 'указано моделью как недостающее',
      scanned: params.paths.length,
      hits: added,
    });
  }
}
