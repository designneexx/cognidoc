import type { DocCategory, DocNode, DocPage } from './doc';

/**
 * Граф категории: её сущности и то, куда они ведут.
 *
 * Правило схлопывания задано назначением графа, а не удобством рисования:
 * сущность из ЧУЖОЙ категории на экран не попадает — вместо неё ставится
 * сама категория. Без этого категория на 72 сущности утаскивала бы за собой
 * ещё сотню чужих узлов, и граф превращался бы в общую паутину проекта,
 * в которой нельзя прочитать ничего своего.
 *
 * Проверено на корпусе проекта: наружу ведут 2054 ребра, и они схлопываются
 * в десятки категорий — на экране остаётся до 74 элементов вместо сотен.
 *
 * Чистая функция, а не чтение DOC изнутри: данные приходят аргументами,
 * поэтому граф проверяется на синтетике без загрузки всего представления.
 */

export type GraphNodeKind = 'entity' | 'category';

export type GraphNode = {
  id: string;
  kind: GraphNodeKind;
  /** Что написано крупно: смысловое имя сущности или название категории. */
  label: string;
  /** Что написано мелко: исходное имя в коде или число узлов категории. */
  sublabel: string;
  /** Для сущности — где она объявлена, чтобы показать и открыть. */
  relPath?: string;
  name?: string;
  /** Класс метода: `Bench` для `Bench.run`. */
  owner?: string;
  line?: number;
  category?: string;
  description?: string;
  detail?: string;
  /**
   * Роль чужой категории на этом графе.
   *
   * Нужна отдельно от `kind`, потому что направления два, и на экране они
   * означают разное: `dependency` — на кого опираемся, `user` — кто опирается
   * на нас. Читатель должен видеть это до того, как прочтёт подпись.
   */
  role?: 'dependency' | 'user' | 'both';
};

export type GraphEdge = {
  id: string;
  source: string;
  target: string;
  /**
   * Три вида, потому что три разных смысла и три разных цвета на экране.
   *
   * `inner` — зависимость внутри категории. `outer` — сущность опирается
   * на чужую возможность. `incoming` — чужая возможность опирается на эту;
   * направление уже обратное, и без отдельного вида читатель не отличит,
   * отдаёт он или берёт.
   */
  kind: 'inner' | 'outer' | 'incoming';
};

export type CategoryGraph = {
  nodes: GraphNode[];
  edges: GraphEdge[];
  stats: {
    entities: number;
    /** Категории, на которые опирается эта. */
    dependencies: number;
    /** Категории, которые опираются на эту. */
    users: number;
    inner: number;
    outer: number;
    incoming: number;
    /** Связи в части, которых нет ни в одной категории: показать некуда. */
    unresolved: number;
  };
};

/** Ключ сущности: имя без пути неоднозначно, путь без имени — не адрес. */
export function entityKey(relPath: string, name: string): string {
  return `${relPath}::${name}`;
}

export function entityNodeId(relPath: string, name: string): string {
  return `entity:${entityKey(relPath, name)}`;
}

export function categoryNodeId(name: string): string {
  return `category:${name}`;
}

/** Короткая подпись: длинная ломает раскладку сильнее, чем отсутствие подписи. */
function shorten(text: string, limit: number): string {
  const flat = text.trim().replace(/\s+/g, ' ');

  if (flat.length <= limit) return flat;

  const cut = flat.slice(0, limit);
  const space = cut.lastIndexOf(' ');

  return `${space > limit * 0.6 ? cut.slice(0, space) : cut}…`;
}

/** Какие категории содержат каждую сущность: по этой карте работает схлопывание. */
function categoriesByEntity(categories: DocCategory[]): Map<string, string[]> {
  const map = new Map<string, string[]>();

  for (const category of categories) {
    for (const node of category.nodes ?? []) {
      const key = entityKey(node.relPath, node.name);
      const existing = map.get(key);

      if (existing) {
        if (!existing.includes(category.name)) existing.push(category.name);
        continue;
      }

      map.set(key, [category.name]);
    }
  }

  return map;
}

/** Сущность на странице файла: она несёт связи, которых нет в списке категории. */
function findNode(page: DocPage | undefined, name: string, owner?: string): DocNode | undefined {
  return page?.nodes.find((node) => node.name === name && node.owner === owner);
}

export function isCallableKind(kind: string): boolean {
  return /функц|метод|function|method/i.test(kind);
}

export function isContainerKind(kind: string): boolean {
  return /класс|объект|class|object/i.test(kind);
}

export function hasCallableInRange(
  item: DocCategory['nodes'][number],
  pages: Record<string, DocPage>,
): boolean {
  return (pages[item.relPath]?.nodes ?? []).some(
    (node) =>
      isCallableKind(node.kind) && node.fromLine >= item.fromLine && node.toLine <= item.toLine,
  );
}

/**
 * Кто зависит от кого — по всему корпусу, из одних только `dependencies`.
 *
 * Обратные связи берутся отсюда, а не из поля `dependents` страницы.
 * Причина не в экономии: `dependents` описывает ровно те же рёбра с другой
 * стороны (проверено на корпусе — рёбер, существующих только там, ноль).
 * Держать единственным источником `dependencies` значит не зависеть от того,
 * заполнила ли вторая сторона обратный список: страница отвечает на «кто
 * на нас опирается» одинаково, даже если половина корпуса описывает связи
 * в одну сторону.
 */
function buildReverseIndex(pages: Record<string, DocPage>): Map<string, Set<string>> {
  const reverse = new Map<string, Set<string>>();

  for (const page of Object.values(pages)) {
    for (const node of page.nodes) {
      const sourceKey = entityKey(node.relPath, node.name);

      for (const relation of node.dependencies) {
        const targetKey = entityKey(relation.relPath, relation.name);
        if (sourceKey === targetKey) continue;

        const users = reverse.get(targetKey);
        if (users) users.add(sourceKey);
        else reverse.set(targetKey, new Set([sourceKey]));
      }
    }
  }

  return reverse;
}

export function buildCategoryGraph(
  category: DocCategory,
  categories: DocCategory[],
  pages: Record<string, DocPage>,
): CategoryGraph {
  const ownerOf = categoriesByEntity(categories);
  const reverse = buildReverseIndex(pages);
  const own = (category.nodes ?? []).filter(
    (item) =>
      isCallableKind(item.kind) || (isContainerKind(item.kind) && hasCallableInRange(item, pages)),
  );
  const ownKeys = new Set(own.map((node) => entityKey(node.relPath, node.name)));
  const nodes: GraphNode[] = [];
  const edges: GraphEdge[] = [];
  const seenEdge = new Set<string>();
  /** Категории, на которые опираемся: сколько сущностей к ним ведут. */
  const dependencies = new Map<string, number>();
  /** Категории, которые опираются на нас: сколько связей к нам идёт. */
  const users = new Map<string, number>();
  const pageNodeMap = new Map<string, DocNode>(
    Object.values(pages).flatMap((item) =>
      item.nodes.map((node) => [entityNodeId(node.relPath, node.name), node]),
    ),
  );

  let inner = 0;
  let outer = 0;
  let incoming = 0;
  let unresolved = 0;

  const addEdge = (source: string, target: string, kind: GraphEdge['kind']): void => {
    if (source === target) return;

    const id = `${source}->${target}`;
    if (seenEdge.has(id)) return;
    seenEdge.add(id);

    edges.push({ id, source, target, kind });
    if (kind === 'inner') inner++;
    else if (kind === 'outer') outer++;
    else incoming++;
  };

  for (const item of own) {
    const id = entityNodeId(item.relPath, item.name);
    const pageNode = pageNodeMap.get(id);

    nodes.push({
      id,
      kind: 'entity',
      label: item.label ?? item.name,
      sublabel: item.label ? item.name : item.kind,
      relPath: item.relPath,
      name: item.name,
      ...(item.owner ? { owner: item.owner } : {}),
      line: item.fromLine,
      description: item.description,
      detail: pageNode?.detail || item.description,
    });

    const page = pages[item.relPath];
    const source = findNode(page, item.name, item.owner);

    /**
     * Два списка, и оба нужны, но по разным причинам.
     *
     * `dependencies` — на кого опирается эта категория. `dependents` — кто
     * опирается на неё; без него страница отвечала только на половину вопроса
     * «как это связано», и читатель не видел, что на возможность вообще
     * кто-то рассчитывает: на корпусе проекта таких связей 1027 у 46 из 57
     * категорий. Внутри категории дубли отсекаются по ключу ребра, поэтому
     * одна и та же связь дважды не рисуется.
     */
    for (const relation of source?.dependencies ?? []) {
      const targetKey = entityKey(relation.relPath, relation.name);

      if (ownKeys.has(targetKey)) {
        addEdge(id, entityNodeId(relation.relPath, relation.name), 'inner');
        continue;
      }

      const owners = ownerOf.get(targetKey);

      if (!owners || owners.length === 0) {
        // Часть без категории: рисовать её узлом нельзя — на странице её нет.
        unresolved++;
        continue;
      }

      for (const owner of owners) {
        if (owner === category.name) continue;

        dependencies.set(owner, (dependencies.get(owner) ?? 0) + 1);
        addEdge(id, categoryNodeId(owner), 'outer');
      }
    }

    for (const userKey of reverse.get(entityKey(item.relPath, item.name)) ?? []) {
      // Внутренние связи уже нарисованы из `dependencies` своих сущностей.
      if (ownKeys.has(userKey)) continue;

      const owners = ownerOf.get(userKey);
      if (!owners || owners.length === 0) continue;

      for (const owner of owners) {
        if (owner === category.name) continue;

        users.set(owner, (users.get(owner) ?? 0) + 1);
        addEdge(categoryNodeId(owner), id, 'incoming');
      }
    }
  }

  /**
   * Узел чужой категории заводится один, даже если категория одновременно
   * и опора, и пользователь. Роль при этом двойная — иначе один из двух
   * смыслов пришлось бы выбросить.
   */
  const foreignNames = new Set([...dependencies.keys(), ...users.keys()]);

  for (const name of foreignNames) {
    const asDependency = dependencies.get(name) ?? 0;
    const asUser = users.get(name) ?? 0;

    const role: GraphNode['role'] =
      asDependency > 0 && asUser > 0 ? 'both' : asDependency > 0 ? 'dependency' : 'user';

    const parts: string[] = [];
    if (asDependency > 0) parts.push(`опираемся: ${asDependency}`);
    if (asUser > 0) parts.push(`опирается на нас: ${asUser}`);

    nodes.push({
      id: categoryNodeId(name),
      kind: 'category',
      label: shorten(name, 34),
      sublabel: parts.join(' · '),
      category: name,
      role,
    });
  }

  return {
    nodes,
    edges,
    stats: {
      entities: own.length,
      dependencies: dependencies.size,
      users: users.size,
      inner,
      outer,
      incoming,
      unresolved,
    },
  };
}
