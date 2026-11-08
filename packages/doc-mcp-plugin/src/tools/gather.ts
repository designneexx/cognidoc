import type { DocIndex, NodeEntry } from '../docs/load';
import { renderPageCompact, nodeRef } from '../docs/render';
import { resolveNode, search, wordsOf } from '../docs/search';
import type { SnippetReader } from '../docs/snippets';
import type { DocNode, DocPage } from '../docs/types';

/**
 * Сбор материала вокруг темы или файла одним ответом.
 *
 * Смысл в том, чтобы не ходить за одним и тем же трижды. Обычный путь при
 * правке: docs_find → docs_page → docs_node → Read файла. Три вызова плагина
 * и одно чтение стоят дороже, чем один вызов, который сразу отдаёт страницу,
 * сущности, их сигнатуры, участки кода и связи.
 *
 * Здесь же и главная экономия против чтения исходника: документация знает
 * адреса строк, поэтому код можно отдать участками по двадцать строк вместо
 * файла целиком — 1.5 тыс. токенов на медианный файл против 300–600 на участок.
 */

export type GatherInput = {
  /** Тема словами или путь файла. */
  query: string;
  /** Сколько сущностей показывать подробно. */
  nodes?: number;
  /** Сколько связей на сущность перечислять. */
  relations?: number;
  /** Отдавать ли участки кода. */
  snippets?: boolean;
};

export type GatherResult = {
  pages: DocPage[];
  nodes: { entry: NodeEntry; snippet?: string }[];
  capabilities: { name: string; count: number; summary: string }[];
  /** Чего не нашлось: об этом нужно сказать, а не молчать. */
  missing: string[];
};

const DEFAULT_NODES = 6;
const DEFAULT_RELATIONS = 6;

/** Путь или тема? Путь узнаётся по косой черте и расширению — этого достаточно. */
function looksLikePath(query: string): boolean {
  return query.includes('/') || /\.[a-z]{2,4}$/i.test(query);
}

function pagesForQuery(index: DocIndex, query: string): DocPage[] {
  const direct = index.pageByPath.get(query);
  if (direct) return [direct];

  const byPart = index.pages.filter((page) => page.relPath.includes(query));
  if (byPart.length > 0) return byPart.slice(0, 3);

  return [];
}

/** Сущности, которые искомое слово называет, плюс те, что служат нужной возможности. */
function nodesForQuery(index: DocIndex, query: string, pages: DocPage[]): NodeEntry[] {
  /**
   * Файл назван путём — его сущности и нужны. Проверка идёт до сопоставления
   * возможностей: иначе запрос `packages/core/src/authors/critic.ts` совпадал
   * по словам с возможностью «проверка доказательств» и отдавал сущности
   * из чужих файлов, хотя файл найден точно.
   */
  if (pages.length > 0) {
    const pathSet = new Set(pages.map((page) => page.relPath));
    const own = index.nodes.filter((entry) => pathSet.has(entry.node.relPath));

    if (own.length > 0) return own;
  }

  const matched = matchCapabilities(index, query);
  if (matched.length > 0) {
    return matched.flatMap((name) => index.nodesByCapability.get(name) ?? []);
  }

  // Последнее, что можно сделать без модели: обычный текстовый поиск по корпусу.
  return search(index, query, 12)
    .filter((hit) => hit.entry !== undefined)
    .map((hit) => hit.entry!);
}

/**
 * Возможности, подходящие под запрос.
 *
 * Сравнение идёт по словам, а не по подстроке. Прежде здесь стояло
 * `name.includes(query)`, и запрос «управление бюджетом» не находил
 * «управление контекстом и бюджетом обработки» — строка не является
 * подстрокой другой строки, хотя говорит о том же. Слова сравниваются
 * по префиксу: «управлен» и «бюджет» находятся в обоих названиях.
 */
function matchCapabilities(index: DocIndex, query: string): string[] {
  const direct = index.nodesByCapability.get(query);
  if (direct && direct.length > 0) return [query];

  const needles = wordsOf(query);
  if (needles.length === 0) return [];

  const scored = index.capabilities
    .map((capability) => {
      const haystack = wordsOf(`${capability.name} ${capability.rationale}`);
      const hits = needles.filter((needle) =>
        haystack.some((word) => word.startsWith(needle) || needle.startsWith(word)),
      ).length;

      return { name: capability.name, hits, ratio: hits / needles.length };
    })
    // Половина слов запроса должна найтись, иначе совпадение случайно:
    // «управление» одно тянет за собой десяток возможностей.
    .filter((item) => item.hits > 0 && item.ratio >= 0.5)
    .sort((left, right) => right.ratio - left.ratio || right.hits - left.hits);

  return scored.map((item) => item.name);
}

/** Описания возможностей, к которым относятся найденные сущности. */
function capabilitiesOf(
  index: DocIndex,
  pages: DocPage[],
  nodes: NodeEntry[],
): GatherResult['capabilities'] {
  const names = new Set<string>();

  for (const page of pages) for (const group of page.groups ?? []) names.add(group);
  for (const entry of nodes) for (const name of entry.node.capabilities ?? []) names.add(name);

  const described = new Map(index.capabilities.map((item) => [item.name, item]));

  /**
   * Возможность без записи в категориях всё равно называется: сущность на неё
   * ссылается, и умолчать о ней значит отдать материал без той оси, по которой
   * он собран. Описания у такой не будет — только число сущностей.
   */
  return [...names].map((name) => {
    const known = described.get(name);

    return {
      name,
      count: known?.count ?? index.nodesByCapability.get(name)?.length ?? 0,
      summary: known?.summary ?? '',
    };
  });
}

export async function gather(params: {
  index: DocIndex;
  input: GatherInput;
  snippets: SnippetReader;
}): Promise<GatherResult> {
  const { index, input } = params;
  const query = input.query.trim();
  const missing: string[] = [];

  const pages = pagesForQuery(index, query);
  const byName = resolveNode(index, query);
  // Срез делается один раз, ниже: если резать здесь, остаток неизвестен,
  // и сообщить «показано 3 из 8» будет нечем.
  const candidates = byName.length > 0 ? byName : nodesForQuery(index, query, pages);

  if (pages.length === 0 && candidates.length === 0) {
    missing.push(
      looksLikePath(query)
        ? `файла «${query}» нет в документации`
        : `по теме «${query}» ничего не нашлось — попробуй слова из назначения`,
    );
  }

  const limit = input.nodes ?? DEFAULT_NODES;
  const chosen = candidates.slice(0, limit);

  const nodes = await Promise.all(
    chosen.map(async (entry) => ({
      entry,
      snippet:
        input.snippets === false
          ? undefined
          : await params.snippets.read(entry.node.relPath, entry.node.fromLine, entry.node.toLine),
    })),
  );

  if (candidates.length > chosen.length) {
    missing.push(`сущностей в теме больше: показано ${chosen.length} из ${candidates.length}`);
  }

  return {
    pages,
    nodes,
    capabilities: capabilitiesOf(index, pages, chosen),
    missing,
  };
}

// ───────────────────────────────────────────────────────────────── отдача ──

function renderNodeBlock(
  entry: NodeEntry,
  snippet: string | undefined,
  relationLimit: number,
): string[] {
  const node: DocNode = entry.node;
  const parts: string[] = [
    `### ${node.name} — ${node.kind}, ${node.relPath}:${node.fromLine}-${node.toLine}`,
  ];

  if (node.capabilities?.length) parts.push(`Возможности: ${node.capabilities.join(', ')}`);
  if (node.tags?.length) parts.push(`Метки: ${node.tags.join(', ')}`);

  parts.push('', (node.detail || node.description).trim());

  if (node.declaration) parts.push('', '```ts', node.declaration, '```');

  const deps = (node.dependencies ?? []).slice(0, relationLimit);
  if (deps.length > 0) {
    parts.push('', 'Использует:');
    for (const rel of deps) {
      parts.push(`- ${nodeRef(rel.name, rel.relPath, rel.fromLine, rel.toLine)}`);
    }
  }

  const dependents = (node.dependents ?? []).slice(0, relationLimit);
  if (dependents.length > 0) {
    parts.push('', 'Используется в:');
    for (const rel of dependents) {
      parts.push(`- ${nodeRef(rel.name, rel.relPath, rel.fromLine, rel.toLine)}`);
    }
  }

  if (snippet) parts.push('', 'Участок кода:', '```ts', snippet, '```');

  return parts;
}

/**
 * Текст для модели. Порядок разделов задан: сначала что это с точки зрения
 * назначения, потом как устроено, потом где связи. Модель читает сверху вниз
 * и часто останавливается раньше — значит первым должно идти самое нужное.
 */
export function renderGather(result: GatherResult, relationLimit = DEFAULT_RELATIONS): string {
  const parts: string[] = [];

  if (result.capabilities.length > 0) {
    parts.push('## Возможности');
    for (const capability of result.capabilities) {
      parts.push(
        `- ${capability.name} (сущностей: ${capability.count})` +
          (capability.summary ? ` — ${capability.summary.slice(0, 200)}` : ''),
      );
    }
    parts.push('');
  }

  for (const page of result.pages) {
    parts.push('## Часть системы', '', renderPageCompact(page), '');
  }

  if (result.nodes.length > 0) {
    parts.push('## Сущности');
    for (const item of result.nodes) {
      parts.push(...renderNodeBlock(item.entry, item.snippet, relationLimit), '');
    }
  }

  if (result.missing.length > 0) {
    parts.push('## Чего нет', ...result.missing.map((item) => `- ${item}`));
  }

  return parts.join('\n').trim();
}
