import { graphlib, layout } from '@dagrejs/dagre';

type Service = { id: string; dependencies: ReadonlySet<string> };
type Point = { x: number; y: number };
type Position = Point & { z: number };

/** Длинные цепочки складываем в соседние колонки. Конец каждой колонки
 * оказывается рядом с началом следующей. Отдельно стоящие галактики не теряются. */
function columns(order: string[]): Map<string, Point> {
  const height = Math.round(Math.sqrt(order.length));
  return new Map(
    order.map((id, index) => {
      const column = Math.floor(index / height);
      const count = Math.min(height, order.length - column * height);
      const row = (index % height) - (count - 1) / 2;
      return [id, { x: column * 135, y: row * (column % 2 ? 100 : -100) }];
    }),
  );
}

/** Dagre прокладывает ломаные, а 3D-сцена проводит отрезки. Сдвигаем
 * промежуточную сферу, если прямое ребро проходит через неё. */
function clearEdges(points: Map<string, Point>, edges: [string, string][]) {
  for (const point of points.values()) {
    const blocked: [number, number][] = [];
    for (const [from, to] of edges) {
      const a = points.get(from)!;
      const b = points.get(to)!;
      if (point.x <= Math.min(a.x, b.x) || point.x >= Math.max(a.x, b.x)) continue;
      const slope = (b.y - a.y) / (b.x - a.x);
      const y = a.y + (point.x - a.x) * slope;
      const radius = 26 * Math.hypot(1, slope);
      blocked.push([y - radius, y + radius]);
    }
    if (!blocked.length) continue;
    for (const dy of [0, -46, 46, -92, 92]) {
      const y = point.y + dy;
      if (blocked.some(([min, max]) => y > min && y < max)) continue;
      const collision = [...points.values()].some(
        (other) => other !== point && other.x === point.x && Math.abs(other.y - y) < 92,
      );
      if (!collision) {
        point.y = y;
        break;
      }
    }
  }
}

function arrange(ids: string[], edges: [string, string][]): Map<string, Point> {
  if (!edges.length) return columns(ids);
  // При большой плотности построение вспомогательных уровней Dagre
  // обходится дорого. Сначала размещаем галактики с преобладанием исходящих связей.
  if (edges.length > ids.length * 3) {
    const score = new Map(ids.map((id) => [id, 0]));
    for (const [from, to] of edges) {
      score.set(from, score.get(from)! + 1);
      score.set(to, score.get(to)! - 1);
    }
    return columns(ids.sort((a, b) => score.get(b)! - score.get(a)!));
  }
  const graph = new graphlib.Graph();
  graph.setGraph({ rankdir: 'LR', ranker: 'longest-path', ranksep: 12, nodesep: 56 });
  // Внутренние словари Dagre не должны принять имя вроде constructor за своё поле.
  const key = (id: string) => 'service:' + id;
  for (const id of ids) graph.setNode(key(id), { width: 88, height: 72 });
  for (const [from, to] of edges) graph.setEdge(key(from), key(to), {});
  layout(graph);
  const width = graph.graph().width! - 88;
  const height = graph.graph().height! - 72;
  const point = (id: string) => graph.node(key(id)) as Point;
  if (height > Math.max(390, width * 2) || width > Math.max(440, height * 3)) {
    return columns(ids.sort((a, b) => point(a).x - point(b).x || point(a).y - point(b).y));
  }
  const scale = Math.min(1.75, Math.max(1, (width * 0.75) / Math.max(height, 1)));
  const points = new Map(ids.map((id) => [id, { x: point(id).x, y: -point(id).y * scale }]));
  clearEdges(points, edges);
  return points;
}

/** Фиксированный порядок сохраняет вид при повторной загрузке и наведении.
 * В начальном ракурсе потребители расположены слева от зависимостей. */
export function serviceLayout(nodes: readonly Service[]): Map<string, Position> {
  const byName = new Map(nodes.map((node) => [node.id, node]));
  const ids = [...byName.keys()].sort();
  if (!ids.length) return new Map();
  const edges: [string, string][] = [];
  for (const id of ids)
    for (const to of [...byName.get(id)!.dependencies].sort())
      if (to !== id && byName.has(to)) edges.push([id, to]);
  const points = arrange(ids, edges);
  const list = [...points.values()];
  const center = (axis: keyof Point) => {
    const values = list.map((point) => point[axis]);
    return (Math.min(...values) + Math.max(...values)) / 2;
  };
  const cx = center('x');
  const cy = center('y');
  // У соседних уровней на одной высоте оставляем место под обе подписи.
  const adjacent = list.some((p) =>
    list.some((q) => p.x < q.x && q.x - p.x < 120 && Math.abs(p.y - q.y) < 30),
  );
  const result = new Map<string, Position>();
  for (const [id, point] of points) {
    const x = (point.x - cx) * (adjacent ? 1.3 : 1);
    const y = point.y - cy;
    const z = 45 * Math.sin(x / 44 + y / 110);
    result.set(id, { x, y, z });
  }
  return result;
}
