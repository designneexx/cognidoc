import type { CorpusSource } from '../../corpus/load';
import type { CorpusPage } from '../../corpus/types';
import { lexicalScores } from '../../retrieve/lexical';
import type { CorpusMap } from '../../retrieve/map';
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
 * Связи добавляются к попаданию, но не вместо него: разбор должен находить
 * связь, которой по словам не видно, а не подменять прямое попадание
 * периферией. Поэтому связь даёт вес ниже, чем совпадение по словам.
 */

const RELATED_PER_HIT = 2;
const RELATED_WEIGHT = 1;
const HITS_PER_QUERY = 6;

function toHit(page: CorpusPage, score: number): Hit {
  return { path: page.path, score, kind: page.kind };
}

/** Один запрос: попадания по словам плюс их ближайшие связи. */
function searchOnce(params: {
  query: string;
  source: CorpusSource;
  map: CorpusMap;
  state: ChatState;
  emit: Emit;
}): CorpusPage[] {
  const scored = lexicalScores(params.query, params.source.pages);
  const hits = scored.slice(0, HITS_PER_QUERY);

  params.emit({
    type: 'hits',
    query: params.query,
    scanned: params.source.pages.length,
    hits: hits.map((item) => toHit(item.page, item.score)),
  });

  params.state.triedQueries.add(params.query);

  const byPath = new Map(params.source.pages.map((page) => [page.path, page]));

  for (const hit of hits) takePage(params.state, hit.page, hit.score);

  for (const hit of hits) {
    for (const link of params.map.linksOf(hit.page.path).slice(0, RELATED_PER_HIT)) {
      const page = byPath.get(link.path);
      if (!page) continue;

      // Связь не должна перебить прямое попадание: у связанной единицы вес
      // меньше любого лексического, даже слабого.
      takePage(params.state, page, RELATED_WEIGHT);
    }
  }

  return hits.map((item) => item.page);
}

/** Прогон всех свежих запросов круга. */
export function searchRound(params: {
  queries: string[];
  source: CorpusSource;
  map: CorpusMap;
  state: ChatState;
  emit: Emit;
}): void {
  if (params.queries.length === 0) return;

  params.emit({
    type: 'stage',
    stage: 'search',
    note: `Ищу: ${params.queries.join(' · ')}`,
  });
  params.emit({ type: 'queries', queries: params.queries });

  for (const query of params.queries) {
    searchOnce({ ...params, query });
  }
}

/**
 * Добор по путям, которые назвала проверка достаточности.
 *
 * Это прямое попадание, а не поиск: путь уже проверен по корпусу, поэтому
 * вес максимальный. Отдельная функция нужна потому, что искать по названию
 * файла бессмысленно — лексика сравнивает слова назначения, а не адреса.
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
