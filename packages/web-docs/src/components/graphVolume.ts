import type { DeepNodeItem } from '@cognidoc/contracts';

type WeightedNode = {
  id: string;
  lines: number;
  estimated?: boolean;
  dependencies: Iterable<string>;
};
type Volume = { lines: number; estimated: boolean };

/** Для каждого старта считаем объединение достижимых объявлений. Сложение уже
 * посчитанных поддеревьев неверно для ромбов и циклов. Номер старта служит
 * меткой обхода, одна очередь и массив меток переиспользуются для всего графа. */
export function dependencyVolumes(nodes: Iterable<WeightedNode>): Map<string, Volume> {
  const list = [...nodes];
  const index = new Map(list.map((node, i) => [node.id, i]));
  const outgoing = list.map((node) => {
    const result: number[] = [];
    for (const dependency of node.dependencies) {
      const target = index.get(dependency);
      if (target !== undefined) result.push(target);
    }
    return result;
  });
  const queue = new Uint32Array(list.length);
  const seen = new Uint32Array(list.length);
  const totals = new Map<string, Volume>();
  for (let start = 0; start < list.length; start++) {
    let total = 0;
    let estimated = false;
    const mark = start + 1;
    queue[0] = start;
    seen[start] = mark;
    let end = 1;
    for (let i = 0; i < end; i++) {
      const current = queue[i]!;
      total += list[current]!.lines;
      estimated ||= !!list[current]!.estimated;
      for (const next of outgoing[current]!) {
        if (seen[next] === mark) continue;
        seen[next] = mark;
        queue[end++] = next;
      }
    }
    totals.set(list[start]!.id, { lines: total, estimated });
  }
  return totals;
}

export function volumeRatio(lines: number, maximum: number): number {
  return maximum > 0 ? Math.sqrt(Math.min(1, Math.max(0, lines / maximum))) : 0;
}

/** У старых публикаций есть только диапазон. Исключаем строку объявления
 * и закрывающую скобку блочной функции, не теряя однострочные реализации. */
export function ownCodeLines(
  node: Pick<DeepNodeItem, 'relPath' | 'kind' | 'fromLine' | 'toLine' | 'codeLines'>,
): number {
  if (node.codeLines !== undefined) return node.codeLines;
  const span = node.toLine - node.fromLine + 1;
  if (/^(функция|метод|конструктор|function|method|constructor)$/i.test(node.kind)) {
    return Math.max(1, span - (/\.pyi?$/i.test(node.relPath) ? 1 : 2));
  }
  return Math.max(1, span);
}

const count = new Intl.NumberFormat('ru-RU');
export function volumeLabel(own: number, total: number, estimated: boolean): string {
  return (
    'Строк с зависимостями ' +
    (estimated ? '≈ ' : '') +
    count.format(total) +
    ' · своих ' +
    count.format(own)
  );
}
