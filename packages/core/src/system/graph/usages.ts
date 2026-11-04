import type { Being, DependencyGraph, EntityNode } from '../../types';
import type { SymbolIndex } from '../being/symbolIndex';

/**
 * SystemModel. Где в проекте задействован узел.
 *
 * Нового поиска здесь нет: индекс идентификаторов уже построен для
 * Разрешителя и уже языконезависим — он вытаскивает имена текстом и
 * оставляет только те, что где-то объявлены. Писать анализатор синтаксиса
 * под каждый язык ради этого не нужно и не стоит тех денег.
 *
 * Своё здесь одно — отсев по графу. Из всех упоминаний имени остаются только
 * те, что лежат в файлах, которые этот файл действительно импортируют, плюс
 * он сам. Это снимает главный класс ложных срабатываний — одноимённую
 * сущность в несвязанном файле — и опирается на факт из графа, а не на догадку.
 *
 * Чего метод не умеет и уметь не будет: тёзки внутри связанных файлов,
 * упоминания в комментариях и строках, косвенные вызовы через реэкспорт или
 * внедрение зависимостей. Поэтому найденное идёт материалом автору,
 * а не фактом в документацию.
 */

export type NodeUsage = {
  relPath: string;
  line: number;
  /** Строка целиком: по ней видно, как именно узел применён. */
  text: string;
};

/** Файлы, которым разрешено ссылаться на узел: зависимые плюс его собственный. */
function allowedFiles(relPath: string, being: Being, graph: DependencyGraph): Set<string> {
  const file = being.files.find((item) => item.relPath === relPath);
  if (!file) return new Set([relPath]);

  const dependents = [...(graph.dependents.get(file.id) ?? [])]
    .map((id) => being.files.find((item) => item.id === id)?.relPath)
    .filter((path): path is string => path !== undefined);

  return new Set([relPath, ...dependents]);
}

/** Строка внутри самого объявления — не использование, а оно само. */
function isDeclarationItself(usage: NodeUsage, node: EntityNode): boolean {
  return usage.relPath === node.relPath && usage.line >= node.fromLine && usage.line <= node.toLine;
}

export function usagesOf(
  node: EntityNode,
  index: SymbolIndex,
  being: Being,
  graph: DependencyGraph,
  limit: number,
): NodeUsage[] {
  const allowed = allowedFiles(node.relPath, being, graph);

  return (index.usages.get(node.name) ?? [])
    .filter((usage) => allowed.has(usage.relPath))
    .filter((usage) => !isDeclarationItself(usage, node))
    .slice(0, limit);
}

/** Сколько разных файлов задействуют узел: грубая мера его распространённости. */
export function reachOf(usages: NodeUsage[]): number {
  return new Set(usages.map((usage) => usage.relPath)).size;
}

export function dependenciesOf(
  node: EntityNode,
  entities: EntityNode[],
  index: SymbolIndex,
  being: Being,
  graph: DependencyGraph,
): { entity: EntityNode; usages: NodeUsage[] }[] {
  const result: { entity: EntityNode; usages: NodeUsage[] }[] = [];

  for (const entity of entities) {
    // Сущность не считаем зависимостью самой себя.
    if (
      entity.relPath === node.relPath &&
      entity.name === node.name &&
      entity.fromLine === node.fromLine &&
      entity.toLine === node.toLine
    ) {
      continue;
    }

    const usages = usagesOf(entity, index, being, graph, Number.MAX_SAFE_INTEGER).filter(
      (usage) =>
        usage.relPath === node.relPath && usage.line >= node.fromLine && usage.line <= node.toLine,
    );

    if (usages.length > 0) {
      result.push({ entity, usages });
    }
  }

  return result;
}

export function dependentsOf(
  node: EntityNode,
  entities: EntityNode[],
  index: SymbolIndex,
  being: Being,
  graph: DependencyGraph,
): { entity: EntityNode; usages: NodeUsage[] }[] {
  const result: { entity: EntityNode; usages: NodeUsage[] }[] = [];

  for (const candidate of entities) {
    const [dependency] = dependenciesOf(candidate, [node], index, being, graph);

    if (dependency) {
      result.push({ entity: candidate, usages: dependency.usages });
    }
  }

  return result;
}
