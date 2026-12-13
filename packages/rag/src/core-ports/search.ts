import type { SearchHit, SearchProvider, SearchRequest } from '@cognidoc/contracts';
import { IndexUnavailableError, type DocIndex, type RetrievedFragment } from '../index-store';

/**
 * SearchProvider через семантический индекс документации в PostgreSQL.
 *
 * Отдаёт фрагменты, а не пути: Инженеру и Разрешителю нужен текст. У
 * фрагментов-сущностей есть строки кода — по ним ядро само возьмёт участок
 * из своего источника файлов и проверит ссылку, поэтому сюда текст кода
 * не копируется.
 *
 * Пустой индекс — нормальное состояние первого прогона: документация
 * пишется в базу только в конце. Это не ошибка поиска, а «пока нечего
 * найти», и сообщается об этом один раз, а не на каждый вопрос.
 */
export function createRagSearchProvider(index: DocIndex): SearchProvider {
  let reportedEmpty = false;
  /**
   * Подготовка схемы выполняется один раз на прогон.
   *
   * Прежде `prepare()` вызывался на каждый поиск. Внутри него DDL и `connect()`
   * под миграции, а Инженер ищет параллельно: несколько одновременных поисков
   * выедали пул (`max: 4`), и следующий `connect()` висел до таймаута —
   * в консоли это выглядело как «timeout exceeded when trying to connect»,
   * то есть как отказ базы, хотя база работала.
   *
   * Промис, а не флаг: параллельные первые поиски ждут одну и ту же
   * подготовку, а не запускают по своей.
   */
  let prepared: Promise<void> | undefined;

  const ready = (): Promise<void> => {
    prepared ??= index.prepare().catch((error: unknown) => {
      // Неудача снимает кэш подготовки: следующий поиск попробует снова.
      prepared = undefined;
      throw error;
    });

    return prepared;
  };

  return {
    async search(request: SearchRequest): Promise<SearchHit[]> {
      try {
        await ready();
        return await collectHits(index, request);
      } catch (error) {
        if (error instanceof IndexUnavailableError) {
          if (!reportedEmpty) process.stderr.write(`[search] индекс пуст: ${error.message}\n`);
          reportedEmpty = true;
          return [];
        }
        process.stderr.write(`[search] ошибка поиска: ${describe(error)}\n`);
        return [];
      }
    },
  };
}

/** Фрагменты по всем вопросам без повторов, не больше лимита. */
async function collectHits(index: DocIndex, request: SearchRequest): Promise<SearchHit[]> {
  const queries = request.questions.length > 0 ? request.questions : [request.componentPurpose];
  const seen = new Set<string>();
  const hits: SearchHit[] = [];

  for (const query of queries) {
    const outcome = await index.searcher.search(query, request.limit);

    for (const fragment of outcome.fragments) {
      const key = `${fragment.path}#${fragment.name ?? ''}:${fragment.text.slice(0, 40)}`;
      if (seen.has(key)) continue;
      seen.add(key);

      hits.push(toHit(fragment));
      if (hits.length >= request.limit) return hits;
    }
  }

  return hits;
}

function toHit(fragment: RetrievedFragment): SearchHit {
  const located = fragment.relPath && fragment.fromLine && fragment.toLine;

  return {
    text: fragment.text,
    source: `документация: ${fragment.title ?? fragment.path}`,
    score: fragment.score,
    ...(located
      ? { relPath: fragment.relPath, fromLine: fragment.fromLine, toLine: fragment.toLine }
      : {}),
  };
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
