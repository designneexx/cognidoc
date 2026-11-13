import type { CrossBoundaryRelation, EntityRelation } from '../../types';
import type { TracedBoundary } from '../orchestration/run/boundary';

/**
 * SystemModel. Переходы через границу — в связях сущностей.
 *
 * Документация описывает сущности по файлам, а переход между пакетами
 * в эту картину не помещается: клиент и сервер друг друга не импортируют,
 * и в списке зависимостей у вызывающей сущности обработчика нет. Поэтому
 * переход добавляется к связям явно — со своим основанием, вердиктом
 * и уверенностью, а не растворяется среди обычных упоминаний.
 *
 * Отдельная тонкость: если связь уже есть (оба конца в одном пакете и
 * импорт был), она не дублируется — к ней лишь дописывается переход.
 * Порядок и состав прежних связей при этом не меняется, иначе документ
 * разошёлся бы с тем, что было проверено.
 */

type NodeLike = {
  name: string;
  relPath: string;
  dependencies: EntityRelation[];
};

/** Тот ли это конец связи: имя и файл совпали. */
const sameSide = (
  relation: { name: string; relPath: string },
  side: { name: string; relPath: string },
): boolean => relation.name === side.name && relation.relPath === side.relPath;

/** Связь с уже вложенным переходом. */
function withBoundary(relation: EntityRelation, boundary: CrossBoundaryRelation): EntityRelation {
  return { ...relation, boundary };
}

/** Новая связь для перехода, которого в зависимостях не было. */
function boundaryRelation(boundary: CrossBoundaryRelation): EntityRelation {
  return {
    name: boundary.to.name,
    relPath: boundary.to.relPath,
    fromLine: boundary.to.fromLine,
    toLine: boundary.to.toLine,
    declaration: boundary.to.declaration ?? '',
    usages: [],
    boundary,
  };
}

/** Связи узла после вложения переходов: прежние на месте, новые в конце. */
function dependenciesOf(node: NodeLike, boundaries: CrossBoundaryRelation[]): EntityRelation[] {
  const outgoing = boundaries.filter(
    (boundary) => boundary.from.relPath === node.relPath && boundary.from.name === node.name,
  );
  if (outgoing.length === 0) return node.dependencies;

  const existing = node.dependencies.map((relation) => {
    const match = outgoing.find((boundary) => sameSide(relation, boundary.to));

    return match ? withBoundary(relation, match) : relation;
  });

  const added = outgoing
    .filter((boundary) => !node.dependencies.some((relation) => sameSide(relation, boundary.to)))
    .map(boundaryRelation);

  return [...existing, ...added];
}

/**
 * Узлы страницы с вложенными переходами.
 *
 * Возвращаются новые объекты, а не изменённые: те же узлы лежат в
 * представлениях, которые уже прошли проверку и ушли в снимки этапов.
 * Правка на месте задним числом переписала бы историю прогона.
 */
export function attachBoundaries<T extends NodeLike>(nodes: T[], traced: TracedBoundary[]): T[] {
  if (traced.length === 0) return nodes;

  const boundaries = traced.map((item) => item.relation);

  return nodes.map((node) => {
    const dependencies = dependenciesOf(node, boundaries);

    return dependencies === node.dependencies ? node : { ...node, dependencies };
  });
}
