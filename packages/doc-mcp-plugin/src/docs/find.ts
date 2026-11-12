import { log } from '../logger';
import type { DocIndex, NodeEntry } from './load';
import { search, type SearchHit } from './search';

/**
 * Семантический поиск внутри `docs_find`.
 *
 * Контракт инструмента не меняется: те же аргументы и тот же формат ответа.
 * Меняется источник: вместо совпадения по словам — ближайшие по смыслу
 * фрагменты. Это отвечает на вопрос, сформулированный не теми словами, что в
 * документации: «кто читает конфиг» находит страницу про окружение, хотя
 * слова «конфиг» в ней может не быть.
 *
 * Типы RAG сюда не протекают. На границе — структурный `Fragment`, у которого
 * нужны только адрес и имя сущности; остальное берётся из собственного индекса
 * плагина. Так плагин не зависит от внутренностей поиска, а поиск — от формы
 * документации.
 */

/** Что нужно от найденного фрагмента: адрес сущности и вес. */
export type Fragment = {
  /** Путь страницы корпуса (он же `relPath` страницы или `возможность: Имя`). */
  path: string;
  score: number;
  /** Есть только у сущностей: имя и файл объявления. */
  name?: string;
  relPath?: string;
};

export type SemanticFinder = (query: string, limit: number) => Promise<Fragment[]>;

export type FindResult = { hits: SearchHit[]; source: 'semantic' | 'lexical' };

/**
 * Фрагменты → попадания в терминах плагина.
 *
 * Сущность отыскивается в индексе по паре «файл объявления + имя»: имена-дубли
 * в проекте нормальны, и брать первое совпадение по имени значило бы показать
 * не ту функцию. Если такой сущности в индексе нет (страница отфильтрована как
 * шум), фрагмент пропускается: лучше меньше, чем ссылка на несуществующее.
 */
export function hitsOfFragments(
  index: DocIndex,
  fragments: Fragment[],
  limit: number,
): SearchHit[] {
  const byRelPathAndName = new Map<string, NodeEntry>();

  for (const entry of index.nodes) {
    byRelPathAndName.set(`${entry.node.relPath}#${entry.node.name}`, entry);
  }

  const seen = new Set<string>();
  const hits: SearchHit[] = [];

  for (const fragment of fragments) {
    if (hits.length >= limit) break;

    if (fragment.name && fragment.relPath) {
      const entry = byRelPathAndName.get(`${fragment.relPath}#${fragment.name}`);
      if (!entry) continue;

      const key = `node:${entry.key}`;
      if (seen.has(key)) continue;
      seen.add(key);

      hits.push({ kind: 'node', score: fragment.score, pagePath: entry.pagePath, entry });
      continue;
    }

    const page = index.pageByPath.get(fragment.path);
    if (!page) continue;

    const key = `page:${page.relPath}`;
    if (seen.has(key)) continue;
    seen.add(key);

    hits.push({ kind: 'page', score: fragment.score, pagePath: page.relPath, page });
  }

  return hits;
}

/**
 * Поиск с откатом.
 *
 * Индекс может быть не настроен, база — недоступна, а индекс — ещё не
 * собран. Ни один из этих случаев не повод отвечать «ничего не найдено»:
 * отбор по словам уже работает и не требует ничего, кроме документации.
 * Причина уходит в stderr, чтобы сломанная база не выглядела как отсутствие
 * материала.
 */
export async function findHits(params: {
  index: DocIndex;
  query: string;
  limit: number;
  semantic?: SemanticFinder;
}): Promise<FindResult> {
  if (params.semantic) {
    try {
      const fragments = await params.semantic(params.query, params.limit);
      const hits = fragments ? hitsOfFragments(params.index, fragments, params.limit) : [];

      if (hits.length > 0) return { hits, source: 'semantic' };

      log.info(`семантический поиск не дал попаданий, откат на слова: «${params.query}»`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log.warn(`семантический поиск недоступен, откат на слова: ${message}`);
    }
  }

  return { hits: search(params.index, params.query, params.limit), source: 'lexical' };
}
