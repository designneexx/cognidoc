import type { CorpusPage, HypothesisLink } from '../corpus/types';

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
 * Переход — адрес, названный в двух местах: клиент шлёт запрос на `/api/chat`,
 * сервер его принимает. Связи не видно ни в одном графе импортов, потому что
 * пакеты друг друга не импортируют. Приходит она только из документации —
 * вместе с вердиктом и уверенностью, которые поставил генератор. Здесь она
 * не пересчитывается: RAG не повышает уверенность и не строит переходов сам.
 *
 * Строится один раз при загрузке корпуса: обход 3872 связей на каждый вопрос
 * был бы лишней работой, а результат от вопроса не зависит.
 */

export type MapKind = 'direct' | 'indirect' | 'implicit' | 'boundary';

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

/**
 * Потолок веса перехода.
 *
 * Ниже прямой связи намеренно: прямой вызов подтверждён графом импортов,
 * а переход — совпадением адреса, и даже сильнейшее его основание не даёт
 * права встать выше факта. Слабый переход опускается ещё ниже — по той
 * уверенности, которую поставил генератор, без собственных поправок.
 */
const BOUNDARY_CEILING = 0.9;

type Adjacency = Map<string, Set<string>>;

/** Переходы по адресам: путь узла, куда ведёт, и вес из уверенности генератора. */
type Boundaries = Map<string, { path: string; weight: number; via: string }[]>;

/** Вес перехода: уверенность генератора, но не выше потолка и не выше прямого. */
function boundaryWeight(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return IMPLICIT_WEIGHT;

  return Math.min(value, BOUNDARY_CEILING);
}

/**
 * Переходы из документации, как их опубликовал генератор.
 *
 * Читаются оба конца: связь полезна в обе стороны, но вес у неё один —
 * тот, что стоит в самой связи. Отвергнутое (`refuted`) не берётся:
 * переход, который код не подтвердил, — не связь.
 */
function boundariesOf(pages: CorpusPage[]): Boundaries {
  const links: Boundaries = new Map();

  const add = (from: string, to: string, weight: number, via: string): void => {
    if (!from || !to || from === to) return;

    const list = links.get(from) ?? [];
    list.push({ path: to, weight, via });
    links.set(from, list);
  };

  const seen = new Set<HypothesisLink>();
  for (const page of pages) {
    for (const edge of page.hypotheses ?? []) {
      if (seen.has(edge)) continue;
      seen.add(edge);
      add(edge.from, edge.to, boundaryWeight(edge.confidence), edge.via);
      add(edge.to, edge.from, boundaryWeight(edge.confidence), edge.via);
    }
    for (const node of page.nodes) {
      for (const relation of node.dependencies ?? []) {
        const boundary = relation.boundary;
        if (!boundary || boundary.verdict.status === 'refuted') continue;

        const weight = boundaryWeight(boundary.confidence.value);
        const via = boundary.match.detail;
        add(page.path, boundary.to.relPath, weight, via);
        add(boundary.to.relPath, page.path, weight, via);
      }
    }
  }

  return links;
}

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
        // Переход — не импорт. Если бы он считался прямым ребром, вес
        // перехода подменялся бы весом вызова, и связь между пакетами
        // выглядела бы подтверждённой графом.
        if (relation.boundary) continue;

        add(out, page.path, relation.relPath);
        add(into, relation.relPath, page.path);
      }
      for (const relation of node.dependents ?? []) {
        add(out, relation.relPath, page.path);
        add(into, page.path, relation.relPath);
      }
    }

    /**
     * Связи уровня файла.
     *
     * У тестов сущностей почти нет, а импорт проверяемого модуля есть:
     * без этих рёбер страница теста оставалась изолированной, и связь
     * «код ↔ тест» не находилась ни в одну сторону.
     */
    for (const relPath of page.dependsOn ?? []) {
      add(out, page.path, relPath);
      add(into, relPath, page.path);
    }
    for (const relPath of page.usedBy ?? []) {
      add(out, relPath, page.path);
      add(into, page.path, relPath);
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
/**
 * Переходы одной единицы.
 *
 * Пропускаются те, что уже есть в графе: прямое ребро весом выше, и
 * подменять его переходом значило бы понизить подтверждённую связь.
 */
function pushBoundaries(
  links: Map<string, Link>,
  path: string,
  direct: string[],
  boundaries: Boundaries,
): void {
  for (const boundary of boundaries.get(path) ?? []) {
    if (direct.includes(boundary.path)) continue;

    push(links, {
      path: boundary.path,
      kind: 'boundary',
      via: boundary.via,
      weight: boundary.weight,
    });
  }
}

function buildLinks(
  path: string,
  out: Adjacency,
  into: Adjacency,
  capabilitiesByPath: Map<string, Set<string>>,
  boundaries: Boundaries,
): Link[] {
  const links = new Map<string, Link>();
  const direct = [...(out.get(path) ?? []), ...(into.get(path) ?? [])];

  for (const neighbour of direct)
    push(links, { path: neighbour, kind: 'direct', via: '', weight: DIRECT_WEIGHT });

  pushBoundaries(links, path, direct, boundaries);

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
  const boundaries = boundariesOf(pages);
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

      const links = buildLinks(path, out, into, capabilitiesByPath, boundaries);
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
