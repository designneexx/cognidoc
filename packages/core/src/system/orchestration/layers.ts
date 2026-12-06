import type { EntityNode, Topology } from '../../types';
import { nodeKey } from '../emit/capabilities';
import type { AnatomyRolesContext } from './anatomy';

/**
 * SystemModel. Порядок объяснения сущностей.
 *
 * `detail` — роль сущности в проекте, и её нельзя написать раньше, чем
 * объяснены зависимости: иначе автор пересказывает собственное поведение.
 * Поэтому работа идёт слоями топологии: зависимости раньше зависящих,
 * внутри слоя — параллельно. Соседи по слою не видят результатов друг
 * друга: книга знаний пополняется только после завершения всего слоя.
 *
 * Цикл уже свёрнут `computeTopology` в одну компоненту, то есть в один
 * вызов, поэтому его участники не получают фиктивных готовых ролей.
 */

/** Что уже известно о сущности из разобранных слоёв. */
export type RelationFacts = { description?: string; detail?: string };

/** Связь вместе с фактами о соседе: они идут в промпт явно, а не вместо описания. */
type KnownRelation = EntityNode['dependencies'][number] & RelationFacts;

/** Слой каждой компоненты: 0 — нижний, ни от чего не зависит. */
export function layerIndexOf(topology: Topology): Map<string, number> {
  const index = new Map<string, number>();

  topology.layers.forEach((layer, depth) => {
    for (const component of layer) index.set(component.id, depth);
  });

  return index;
}

/**
 * Раскладка по слоям.
 *
 * Компонента без известного слоя идёт первой: пусть лучше не увидит чужих
 * ролей, чем увидит роли тех, кто на неё опирается.
 */
export function orderByLayers<T>(items: T[], layerOf: (item: T) => number | undefined): T[][] {
  const buckets = new Map<number, T[]>();

  for (const item of items) {
    const layer = layerOf(item) ?? 0;
    const bucket = buckets.get(layer);

    if (bucket) bucket.push(item);
    else buckets.set(layer, [item]);
  }

  return [...buckets.entries()].sort(([left], [right]) => left - right).map(([, list]) => list);
}

/** Слои идут строго по очереди: следующий стартует после завершения предыдущего. */
export async function runInLayers<T>(
  layers: T[][],
  run: (layer: T[]) => Promise<void>,
): Promise<void> {
  for (const layer of layers) await run(layer);
}

/**
 * Контексты с уже известными описаниями и ролями соседей.
 *
 * Возвращаются новые объекты: контексты одного слоя не должны меняться
 * задним числом, когда закончится другой. `detail` дописывается рядом
 * с `description`, а не вместо него.
 */
export function withKnown(
  contexts: Map<string, AnatomyRolesContext>,
  known: Map<string, RelationFacts>,
): Map<string, AnatomyRolesContext> {
  if (known.size === 0) return contexts;

  const enrich = (relation: KnownRelation): KnownRelation => {
    const facts = known.get(nodeKey(relation));
    if (!facts) return relation;

    return {
      ...relation,
      ...(facts.description && !relation.description ? { description: facts.description } : {}),
      ...(facts.detail ? { detail: facts.detail } : {}),
    };
  };

  return new Map(
    [...contexts].map(([key, context]) => [
      key,
      {
        ...context,
        dependencies: context.dependencies.map(enrich),
        dependents: context.dependents.map(enrich),
      },
    ]),
  );
}

/** Запоминает описания и роли узлов для следующих слоёв. */
export function remember(nodes: EntityNode[], known: Map<string, RelationFacts>): void {
  for (const node of nodes) {
    const facts: RelationFacts = { ...known.get(nodeKey(node)) };

    if (node.description) facts.description = node.description;
    if (node.detail) facts.detail = node.detail;
    if (facts.description || facts.detail) known.set(nodeKey(node), facts);
  }
}
