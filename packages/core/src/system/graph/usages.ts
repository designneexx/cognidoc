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

/**
 * Файлы, которым разрешено ссылаться на узел: сам файл и все достижимые
 * зависимые.
 *
 * Обход обратных рёбер обязателен: использование может идти не напрямую,
 * а через barrel-файл или другой промежуточный модуль — потребитель зависит
 * от реэкспорта, а не от файла объявления. Прежде брались только
 * непосредственные зависимые, и такая связь отбрасывалась: у узла оставались
 * пустыми и `dependencies`, и `dependents`.
 *
 * `visited` защищает от циклов: в графе они есть, и без него обход не
 * закончился бы.
 */
function allowedFiles(relPath: string, being: Being, graph: DependencyGraph): Set<string> {
  const file = being.files.find((item) => item.relPath === relPath);
  if (!file) return new Set([relPath]);

  const byId = new Map(being.files.map((item) => [item.id, item]));
  const allowed = new Set<string>([relPath]);
  const visited = new Set<string>([file.id]);
  const queue = [file.id];

  while (queue.length > 0) {
    const id = queue.shift()!;

    for (const dependent of graph.dependents.get(id) ?? []) {
      if (visited.has(dependent)) continue;

      visited.add(dependent);
      const path = byId.get(dependent)?.relPath;
      if (path) allowed.add(path);
      queue.push(dependent);
    }
  }

  return allowed;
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
  /**
   * Кэш разрешённых файлов по пути.
   *
   * Связи ищутся для каждой сущности, а файлов на порядок меньше. Без кэша
   * обход зависимых повторялся бы тысячи раз за фазу.
   */
  cache?: Map<string, Set<string>>,
): NodeUsage[] {
  let allowed = cache?.get(node.relPath);

  if (!allowed) {
    allowed = allowedFiles(node.relPath, being, graph);
    cache?.set(node.relPath, allowed);
  }

  return (index.usages.get(node.name) ?? [])
    .filter((usage) => allowed.has(usage.relPath))
    .filter((usage) => !isDeclarationItself(usage, node))
    .slice(0, limit);
}

/** Сколько разных файлов задействуют узел: грубая мера его распространённости. */
export function reachOf(usages: NodeUsage[]): number {
  return new Set(usages.map((usage) => usage.relPath)).size;
}

/** Одна и та же сущность: файл, имя и диапазон совпадают. */
function isSameEntity(left: EntityNode, right: EntityNode): boolean {
  return (
    left.relPath === right.relPath &&
    left.name === right.name &&
    left.fromLine === right.fromLine &&
    left.toLine === right.toLine
  );
}

export function dependenciesOf(
  node: EntityNode,
  entities: EntityNode[],
  index: SymbolIndex,
  being: Being,
  graph: DependencyGraph,
): { entity: EntityNode; usages: NodeUsage[] }[] {
  const result: { entity: EntityNode; usages: NodeUsage[] }[] = [];
  const cache = new Map<string, Set<string>>();

  for (const entity of entities) {
    // Сущность не считаем зависимостью самой себя.
    if (isSameEntity(entity, node)) continue;

    const usages = usagesOf(entity, index, being, graph, Number.MAX_SAFE_INTEGER, cache).filter(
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
  const cache = new Map<string, Set<string>>();

  /**
   * Упоминания цели ищутся один раз на весь обход: зависимые кандидаты
   * проверяются по одному и тому же набору. Прежде `dependenciesOf`
   * вызывался на каждого кандидата и заново обходил граф — на крупном
   * проекте это тысячи лишних проходов.
   */
  const usages = usagesOf(node, index, being, graph, Number.MAX_SAFE_INTEGER, cache);

  for (const candidate of entities) {
    if (isSameEntity(candidate, node)) continue;

    const own = usages.filter(
      (usage) =>
        usage.relPath === candidate.relPath &&
        usage.line >= candidate.fromLine &&
        usage.line <= candidate.toLine,
    );

    if (own.length > 0) {
      result.push({ entity: candidate, usages: own });
    }
  }

  return result;
}
