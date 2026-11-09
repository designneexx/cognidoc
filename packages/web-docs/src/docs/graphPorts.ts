import type { CategoryGraph } from './categoryGraph';

/**
 * Точки подключения рёбер: по своей на каждую линию.
 *
 * Проблема, которую это решает, видна на любом узле с несколькими входами.
 * Узел имеет один входной порт слева, и все линии сходятся в одну точку:
 * десять связей входят в узел по одной и той же прямой, накладываются друг
 * на друга и выглядят как одна жирная линия. Читатель видит «одну связь»
 * там, где их десять, и не может проследить, откуда каждая пришла.
 *
 * Раздача портов по высоте решает это без физики и без перетаскивания:
 * каждая линия получает свою точку, и они перестают совпадать. Порядок
 * берётся по идентификатору ребра, а не по порядку в массиве, — иначе
 * при каждом пересчёте графа линии менялись бы местами.
 */

export type EdgePorts = { sourceHandle: string; targetHandle: string };

export type PortMap = {
  /** Чем подключается каждое ребро. */
  edges: Map<string, EdgePorts>;
  /** Сколько входящих линий у узла: по нему раскладываются порты. */
  incoming: Map<string, number>;
  /** Сколько исходящих. */
  outgoing: Map<string, number>;
};

export function handleId(side: 'in' | 'out', index: number): string {
  return `${side}:${index}`;
}

/**
 * Раздаёт порты всем рёбрам графа.
 *
 * Считаются все виды связи, а не только внутренние: линия к чужой
 * возможности тоже приходит в узел категории, и ей нужна своя точка.
 */
export function assignPorts(graph: CategoryGraph): PortMap {
  const ordered = [...graph.edges].sort((left, right) => left.id.localeCompare(right.id));

  const incoming = new Map<string, string[]>();
  const outgoing = new Map<string, string[]>();

  for (const edge of ordered) {
    incoming.set(edge.target, [...(incoming.get(edge.target) ?? []), edge.id]);
    outgoing.set(edge.source, [...(outgoing.get(edge.source) ?? []), edge.id]);
  }

  const edges = new Map<string, EdgePorts>();

  for (const edge of ordered) {
    const sourceIndex = (outgoing.get(edge.source) ?? []).indexOf(edge.id);
    const targetIndex = (incoming.get(edge.target) ?? []).indexOf(edge.id);

    edges.set(edge.id, {
      sourceHandle: handleId('out', Math.max(0, sourceIndex)),
      targetHandle: handleId('in', Math.max(0, targetIndex)),
    });
  }

  return {
    edges,
    incoming: new Map([...incoming].map(([id, list]) => [id, list.length])),
    outgoing: new Map([...outgoing].map(([id, list]) => [id, list.length])),
  };
}

/** Сколько портов рисовать: хотя бы один, иначе ребру некуда подключиться. */
export function portsOf(count: number | undefined): number {
  return Math.max(1, count ?? 0);
}

/** Положение порта по высоте: равномерно между краями узла. */
export function portOffset(index: number, count: number): string {
  return `${((index + 1) / (count + 1)) * 100}%`;
}
