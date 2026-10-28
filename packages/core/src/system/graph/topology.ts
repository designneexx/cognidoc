import type { Component, DependencyGraph, Topology } from '../../types';

/**
 * SystemModel. Порядок понимания.
 *
 * Две задачи, обе чисто алгоритмические:
 *   1. Циклы. A→B→A встречается в любом реальном проекте, и топологической
 *      сортировки на таком графе не существует. Алгоритм Тарьяна сворачивает
 *      цикл в одну компоненту: такие файлы и в коде живут только вместе,
 *      значит и объясняться должны вместе.
 *   2. Слои. Компонента попадает в слой на единицу выше самой глубокой своей
 *      зависимости. Внутри слоя порядок не важен — можно параллельно.
 */

/**
 * Тарьян, итеративный. Рекурсивный вариант падает по стеку на проектах
 * с длинными цепочками импортов, а это ровно те проекты, ради которых всё затевалось.
 */
function stronglyConnectedComponents(
  nodeIds: string[],
  edgesOf: (id: string) => Iterable<string>,
): string[][] {
  const index = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const result: string[][] = [];

  let counter = 0;

  type Frame = { node: string; neighbours: string[]; cursor: number };

  for (const root of nodeIds) {
    if (index.has(root)) continue;

    const frames: Frame[] = [{ node: root, neighbours: [...edgesOf(root)], cursor: 0 }];
    index.set(root, counter);
    lowlink.set(root, counter);
    counter++;
    stack.push(root);
    onStack.add(root);

    while (frames.length > 0) {
      const frame = frames[frames.length - 1]!;

      if (frame.cursor < frame.neighbours.length) {
        const next = frame.neighbours[frame.cursor]!;
        frame.cursor++;

        if (!index.has(next)) {
          index.set(next, counter);
          lowlink.set(next, counter);
          counter++;
          stack.push(next);
          onStack.add(next);
          frames.push({ node: next, neighbours: [...edgesOf(next)], cursor: 0 });
        } else if (onStack.has(next)) {
          lowlink.set(frame.node, Math.min(lowlink.get(frame.node)!, index.get(next)!));
        }
        continue;
      }

      // Соседи кончились — корень компоненты?
      frames.pop();

      if (lowlink.get(frame.node) === index.get(frame.node)) {
        const component: string[] = [];
        for (;;) {
          const popped = stack.pop()!;
          onStack.delete(popped);
          component.push(popped);
          if (popped === frame.node) break;
        }
        result.push(component);
      }

      const parent = frames[frames.length - 1];
      if (parent) {
        lowlink.set(parent.node, Math.min(lowlink.get(parent.node)!, lowlink.get(frame.node)!));
      }
    }
  }

  return result;
}

function componentId(fileIds: string[]): string {
  const sorted = [...fileIds].sort();
  return sorted.length === 1 ? sorted[0]! : `${sorted[0]}+${sorted.length - 1}`;
}

export function computeTopology(fileIds: string[], graph: DependencyGraph): Topology {
  const dependenciesOf = (id: string): Iterable<string> => graph.dependencies.get(id) ?? [];

  const rawComponents = stronglyConnectedComponents(fileIds, dependenciesOf);

  const components: Component[] = rawComponents.map((fileIdsInComponent) => ({
    id: componentId(fileIdsInComponent),
    fileIds: [...fileIdsInComponent].sort(),
    // Компонента из одного файла всё ещё цикл, если файл импортирует сам себя.
    isCycle:
      fileIdsInComponent.length > 1 ||
      (fileIdsInComponent.length === 1 &&
        (graph.dependencies.get(fileIdsInComponent[0]!)?.has(fileIdsInComponent[0]!) ?? false)),
  }));

  const componentOfFile = new Map<string, string>();
  for (const component of components) {
    for (const fileId of component.fileIds) componentOfFile.set(fileId, component.id);
  }

  // Конденсация: граф компонент гарантированно ациклический.
  const componentDeps = new Map<string, Set<string>>();
  const componentDependents = new Map<string, Set<string>>();
  for (const component of components) {
    componentDeps.set(component.id, new Set());
    componentDependents.set(component.id, new Set());
  }

  for (const component of components) {
    for (const fileId of component.fileIds) {
      for (const dependencyId of dependenciesOf(fileId)) {
        const target = componentOfFile.get(dependencyId);
        if (!target || target === component.id) continue;
        componentDeps.get(component.id)!.add(target);
        componentDependents.get(target)!.add(component.id);
      }
    }
  }

  // Слои по Кану: снимаем те, у кого не осталось неудовлетворённых зависимостей.
  const byId = new Map(components.map((component) => [component.id, component]));
  const remaining = new Map(
    components.map((component) => [component.id, new Set(componentDeps.get(component.id)!)]),
  );

  const layers: Component[][] = [];
  const placed = new Set<string>();

  while (placed.size < components.length) {
    const ready = [...remaining.entries()]
      .filter(([id, deps]) => !placed.has(id) && deps.size === 0)
      .map(([id]) => id)
      .sort();

    if (ready.length === 0) {
      // Недостижимо при корректной конденсации, но молча терять файлы нельзя:
      // остаток кладём последним слоем.
      const leftovers = components.filter((component) => !placed.has(component.id));
      layers.push(leftovers);
      break;
    }

    layers.push(ready.map((id) => byId.get(id)!));
    for (const id of ready) {
      placed.add(id);
      for (const dependent of componentDependents.get(id)!) {
        remaining.get(dependent)?.delete(id);
      }
    }
  }

  return { components, layers };
}

/** Компонента по файлу — Дирижёру, чтобы собирать контекст зависимостей. */
export function indexComponentsByFile(topology: Topology): Map<string, Component> {
  const index = new Map<string, Component>();
  for (const component of topology.components) {
    for (const fileId of component.fileIds) index.set(fileId, component);
  }
  return index;
}
