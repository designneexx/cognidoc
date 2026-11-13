import { log } from '../logger';
import type { Doc, DocNode, DocPage } from './types';

/**
 * То, по чему сервер на самом деле ищет.
 *
 * Загруженный `Doc` — это структура на диске, удобная генератору. Искать по ней
 * неудобно: страницы лежат в объекте по ключу, узлы вложены в страницы, а имя
 * сущности встречается в нескольких файлах. `DocIndex` — плоский вид той же
 * информации, собранный один раз при загрузке.
 */
export type NodeEntry = {
  node: DocNode;
  /** Страница, в разборе которой сущность упомянута. */
  pagePath: string;
  /** Ключ для ссылок: имя плюс файл объявления, потому что имён-дублей 62. */
  key: string;
};

export type DocIndex = {
  doc: Doc;
  pages: DocPage[];
  pageByPath: Map<string, DocPage>;
  nodes: NodeEntry[];
  /** Имя → все сущности с таким именем на разных файлах. */
  nodesByName: Map<string, NodeEntry[]>;
  /**
   * Возможность → сущности, которые ей служат.
   *
   * Без этого индекса плагин не видел главную ось навигации документации:
   * `categories` и `nodes[].capabilities` в него не попадали вовсе, и вопрос
   * «где у нас управление бюджетом» искался только по совпадению слов в тексте.
   */
  nodesByCapability: Map<string, NodeEntry[]>;
  /** Все возможности с описанием и числом сущностей, по убыванию. */
  capabilities: { name: string; rationale: string; summary: string; count: number }[];
};

function keyOf(node: DocNode): string {
  return `${node.relPath}#${node.name}`;
}

/**
 * Файлы, которых не должно быть в навигации.
 *
 * Фильтр стоит здесь, а не только в генераторе, по двум причинам. Первая:
 * документация генерируется редко, а плагин работает всё время, и до
 * перегенерации он обязан не отдавать мусор из старого файла. Вторая: в
 * корпусе этого проекта резервная копия `conductor.ts.bak` весила 13.7 тыс.
 * токенов — больше любого живого файла, и модель, просившая контекст по
 * оркестрации, получала именно её.
 *
 * Генератор такие файлы тоже перестал читать, но полагаться на это нельзя:
 * корпус мог быть собран прежней версией.
 */
const NOISE = [
  '.bak',
  '.orig',
  '.rej',
  '.old',
  '.save',
  '.tmp',
  '__tests__/',
  '.test.',
  '.spec.',
  '.yalc/',
];

function isNoise(relPath: string): boolean {
  return NOISE.some((marker) => relPath.includes(marker));
}

/**
 * Разбирает JSON-текст документации, пришедший из базы.
 *
 * Ошибка здесь фатальна для конкретного вызова, но не для сервера: документация
 * могла ещё не публиковаться, и падать процессом из-за этого незачем. Внятное
 * исключение доедет до модели как текст инструмента, и она скажет об этом
 * человеку — это честнее молчаливого пустого результата.
 */
export function parseDoc(text: string): Doc {
  const parsed = JSON.parse(text) as Doc;

  if (!parsed?.pages || typeof parsed.pages !== 'object') {
    throw new Error('в базе лежит не документация cognidoc: нет поля pages');
  }

  return parsed;
}

export function buildIndex(doc: Doc): DocIndex {
  const allPages = Object.values(doc.pages);
  const pages = allPages.filter((page) => !isNoise(page.relPath));
  const skipped = allPages.length - pages.length;
  const nodes: NodeEntry[] = [];
  const nodesByName = new Map<string, NodeEntry[]>();
  const nodesByCapability = new Map<string, NodeEntry[]>();

  for (const page of pages) {
    for (const node of page.nodes ?? []) {
      const entry: NodeEntry = { node, pagePath: page.relPath, key: keyOf(node) };
      nodes.push(entry);

      const same = nodesByName.get(node.name) ?? [];
      same.push(entry);
      nodesByName.set(node.name, same);

      // Возможности узла плюс категории его страницы: у сущности может быть
      // своя возможность, а у файла — ещё и общая для всех его узлов.
      const capabilities = new Set([
        ...(node.capabilities ?? []),
        ...((node.capabilities ?? []).length === 0 ? (page.groups ?? []) : []),
      ]);

      for (const capability of capabilities) {
        nodesByCapability.set(capability, [...(nodesByCapability.get(capability) ?? []), entry]);
      }
    }
  }

  // Дубли имён — норма, а не дефект: `SYSTEM` есть в трёх файлах. Но повтор
  // одного и того же узла в одном разборе уже шум, и его стоит свернуть.
  for (const [name, list] of nodesByName) {
    if (list.length === 1) continue;

    const unique = new Map(list.map((item) => [item.key, item]));
    nodesByName.set(name, [...unique.values()]);
  }

  const categories = doc.categories ?? [];
  const capabilities = categories
    .map((category) => ({
      name: category.name,
      rationale: category.rationale ?? '',
      summary: category.summary ?? '',
      count: (category.nodes ?? []).length || nodesByCapability.get(category.name)?.length || 0,
    }))
    .sort((left, right) => right.count - left.count);

  log.info(
    `индекс: ${pages.length} страниц, ${nodes.length} сущностей, ` +
      `${nodesByName.size} уникальных имён, ${capabilities.length} возможностей` +
      (skipped > 0 ? `, отсеяно служебных: ${skipped}` : '') +
      `, сгенерировано ${doc.generatedAt}`,
  );

  return {
    doc,
    pages,
    pageByPath: new Map(pages.map((page) => [page.relPath, page])),
    nodes,
    nodesByName,
    nodesByCapability,
    capabilities,
  };
}

/** Откуда кэш берёт документацию: активное поколение в базе. */
export type DocumentationSource = {
  generation(): Promise<string | undefined>;
  documentation(): Promise<{ generation: string; content: string } | undefined>;
};

const NOT_PUBLISHED =
  'документации в базе нет: выполни генерацию или импорт (`npm run docs:index`)';

/**
 * Кэш индекса, привязанный к поколению в базе.
 *
 * Сервер живёт всю сессию, а документация за это время успевает перегенерироваться
 * не раз. Перекачивать 6 МБ JSON на каждый вызов инструмента бессмысленно, но и
 * отдавать вчерашний срез после новой публикации нельзя: модель примет его за
 * текущее состояние. Поэтому решение принимает имя активного поколения — дешёвый
 * запрос, — а TTL нужен только чтобы не спрашивать базу на каждый чих.
 */
export function createIndexCache(
  source: DocumentationSource,
  ttlMs: number,
): () => Promise<DocIndex> {
  let cached: { index: DocIndex; generation: string; checkedAt: number } | undefined;

  return async (): Promise<DocIndex> => {
    const now = Date.now();
    if (cached && now - cached.checkedAt < ttlMs) return cached.index;

    // Поколение не сменилось — перекачивать нечего, даже если TTL истёк.
    const generation = await source.generation();
    if (cached && cached.generation === generation) {
      cached.checkedAt = now;
      return cached.index;
    }

    const stored = await source.documentation();
    if (!stored) throw new Error(NOT_PUBLISHED);

    const index = buildIndex(parseDoc(stored.content));
    cached = { index, generation: stored.generation, checkedAt: now };
    return index;
  };
}
