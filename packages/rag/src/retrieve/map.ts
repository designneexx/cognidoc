import type { CorpusPage } from '../corpus/types';

/**
 * Карта связей корпуса.
 *
 * Три вида связи, и они разные по природе, поэтому и хранятся раздельно.
 *
 * Прямая — вызов: узел A использует узел B. Это факт из графа импортов,
 * его установил код, и спорить с ним нечего.
 *
 * Косвенная — путь через одну единицу: A использует B, B использует C.
 * Факт не слабее прямого, но читается хуже: между A и C может стоять
 * посредник, не имеющий к вопросу отношения.
 *
 * Неявная — общая возможность. Две части, служащие одной возможности, связаны
 * по смыслу, хотя могут не импортировать друг друга вовсе. Именно этих связей
 * не хватало: вопрос «как устроена защита от выдумок» упирался в файлы,
 * которые друг о друге не знают.
 *
 * Строится один раз при загрузке корпуса: обход 3872 связей на каждый вопрос
 * был бы лишней работой, а результат от вопроса не зависит.
 */

export type MapKind = 'direct' | 'indirect' | 'implicit';

export type Link = {
  /** Путь единицы корпуса, с которой связь. */
  path: string;
  kind: MapKind;
  /** Через что связь: имя посредника или общая возможность. */
  via: string;
  weight: number;
};

export type CorpusMap = {
  /** Всё, что связано с единицей, по убыванию веса. */
  linksOf(path: string): Link[];
  /** Единицы, разделяющие возможность. */
  partsOfCapability(capability: string): string[];
  /** Возможности, к которым относится единица. */
  capabilitiesOf(path: string): string[];
  /** Все возможности с числом частей, по убыванию. */
  capabilities(): { name: string; parts: string[] }[];
};

const DIRECT_WEIGHT = 1;
const INDIRECT_WEIGHT = 0.5;
const IMPLICIT_WEIGHT = 0.35;
const IMPLICIT_CAP_LIMIT = 40;

type Adjacency = Map<string, Set<string>>;

/** Соседи по графу сущностей: связь объявлена в самой документации. */
function adjacency(pages: CorpusPage[]): { out: Adjacency; into: Adjacency } {
  const out: Adjacency = new Map();
  const into: Adjacency = new Map();

  const add = (graph: Adjacency, from: string, to: string): void => {
    if (from === to) return;

    const set = graph.get(from) ?? new Set<string>();
    set.add(to);
    graph.set(from, set);
  };

  for (const page of pages) {
    for (const node of page.nodes) {
      for (const relation of node.dependencies ?? []) {
        add(out, page.path, relation.relPath);
        add(into, relation.relPath, page.path);
      }
      for (const relation of node.dependents ?? []) {
        add(out, relation.relPath, page.path);
        add(into, page.path, relation.relPath);
      }
    }
  }

  return { out, into };
}

function push(links: Map<string, Link>, link: Link): void {
  const existing = links.get(link.path);

  if (!existing || existing.weight < link.weight) links.set(link.path, link);
}

/**
 * Связи одной единицы.
 *
 * Порядок весов задан не произвольно: прямая связь всегда важнее косвенной,
 * даже если косвенных к тому же соседу несколько. Складывать их было бы
 * соблазнительно, но тогда широко используемая часть поднималась бы выше той,
 * с которой связь действительная и близкая.
 */
function buildLinks(
  path: string,
  out: Adjacency,
  into: Adjacency,
  capabilitiesByPath: Map<string, Set<string>>,
): Link[] {
  const links = new Map<string, Link>();
  const direct = [...(out.get(path) ?? []), ...(into.get(path) ?? [])];

  for (const neighbour of direct)
    push(links, { path: neighbour, kind: 'direct', via: '', weight: DIRECT_WEIGHT });

  for (const neighbour of direct) {
    for (const second of [...(out.get(neighbour) ?? []), ...(into.get(neighbour) ?? [])]) {
      if (direct.includes(second) || second === path) continue;
      push(links, { path: second, kind: 'indirect', via: neighbour, weight: INDIRECT_WEIGHT });
    }
  }

  const own = capabilitiesByPath.get(path) ?? new Set<string>();
  for (const [other, capabilities] of capabilitiesByPath) {
    if (other === path) continue;

    const shared = [...own].filter((capability) => capabilities.has(capability));
    for (const capability of shared) {
      push(links, {
        path: other,
        kind: 'implicit',
        via: capability,
        weight: IMPLICIT_WEIGHT + Math.min(shared.length, 3) * 0.05,
      });
    }
  }

  return [...links.values()].sort((left, right) => right.weight - left.weight);
}

export function buildCorpusMap(pages: CorpusPage[]): CorpusMap {
  const { out, into } = adjacency(pages);
  const capabilitiesByPath = new Map(pages.map((page) => [page.path, new Set(page.capabilities)]));
  const cache = new Map<string, Link[]>();

  const partsOfCapabilityMap = new Map<string, string[]>();
  for (const page of pages) {
    for (const capability of page.capabilities) {
      partsOfCapabilityMap.set(capability, [
        ...(partsOfCapabilityMap.get(capability) ?? []),
        page.path,
      ]);
    }
  }

  return {
    linksOf(path: string): Link[] {
      const cached = cache.get(path);
      if (cached) return cached;

      const links = buildLinks(path, out, into, capabilitiesByPath);
      cache.set(path, links);

      return links;
    },

    /**
     * Части возможности без её собственной записи в корпусе.
     *
     * Возможность — не место в коде, а назначение; ссылаться на неё как на
     * страницу в ответе нельзя, но перечислить её части — можно и нужно.
     */
    partsOfCapability(capability: string): string[] {
      return (partsOfCapabilityMap.get(capability) ?? []).filter(
        (path) => !path.startsWith('возможность: '),
      );
    },

    capabilitiesOf(path: string): string[] {
      return [...(capabilitiesByPath.get(path) ?? [])];
    },

    capabilities(): { name: string; parts: string[] }[] {
      return [...partsOfCapabilityMap]
        .map(([name, parts]) => ({
          name,
          parts: parts.filter((path) => !path.startsWith('возможность: ')),
        }))
        .filter((item) => item.parts.length > 0)
        .sort((left, right) => right.parts.length - left.parts.length)
        .slice(0, IMPLICIT_CAP_LIMIT);
    },
  };
}
