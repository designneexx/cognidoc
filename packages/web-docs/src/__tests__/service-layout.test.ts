import { describe, expect, it } from 'vitest';
import { serviceLayout } from '../world/serviceLayout';

const service = (id: string, ...dependencies: string[]) => ({
  id,
  dependencies: new Set(dependencies),
});

const lab = [
  service('frontend-host', 'frontend-micro-1', 'frontend-micro-2', 'backend-1'),
  service('frontend-micro-1', 'backend-2'),
  service('frontend-micro-2', 'frontend-micro-1', 'backend-2'),
  service('backend-1', 'backend-3'),
  service('backend-2', 'backend-3'),
  service('backend-3'),
];

describe('Расположение проектов вселенной', () => {
  it('сохраняет позиции при перестановке ответов и порядка импортов', () => {
    const reversed = lab.map((node) => service(node.id, ...[...node.dependencies].reverse()));
    expect(serviceLayout(reversed.reverse())).toEqual(serviceLayout(lab));
  });

  it('рисует восемь связей стенда слева направо, отдельно от других сфер и подписей', () => {
    const layout = serviceLayout(lab);
    const depths = [...layout.values()].map((p) => p.z);
    expect(Math.max(...depths) - Math.min(...depths)).toBeGreaterThan(40);
    // Перспектива камеры вдоль -Z. Проверяем экранные размеры спрайтов 108 × 18.
    const project = (id: string) => {
      const { x, y, z } = layout.get(id)!;
      const scale = 415 / (415 - z);
      return { x: x * scale, y: y * scale, scale, label: (y - 34) * scale };
    };
    for (const { id, dependencies } of lab) {
      const a = project(id);
      for (const other of layout.keys()) {
        if (other === id) continue;
        const b = project(other);
        const width = 54 * (a.scale + b.scale);
        if (Math.abs(a.x - b.x) < width)
          expect(Math.abs(a.label - b.label)).toBeGreaterThan(9 * (a.scale + b.scale));
      }
      for (const target of dependencies) {
        const b = project(target);
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        expect(dx).toBeGreaterThan(0);
        for (const other of layout.keys()) {
          if (other === id || other === target) continue;
          const p = project(other);
          const t = ((p.x - a.x) * dx + (p.y - a.y) * dy) / (dx * dx + dy * dy);
          const k = Math.max(0, Math.min(1, t));
          expect(Math.hypot(p.x - a.x - k * dx, p.y - a.y - k * dy)).toBeGreaterThan(20 * p.scale);
          const start = Math.max(a.x, p.x - 54 * p.scale);
          const end = Math.min(b.x, p.x + 54 * p.scale);
          if (start >= end) continue;
          const y = (x: number) => a.y + ((x - a.x) * dy) / dx - p.label;
          expect(
            Math.min(y(start), y(end)) > 9 * p.scale || Math.max(y(start), y(end)) < -9 * p.scale,
          ).toBe(true);
        }
      }
    }
  });

  it('не добавляет внешние проекты, учитывает циклы и сохраняет отдельные вершины', () => {
    expect(serviceLayout([]).size).toBe(0);
    expect(serviceLayout([service('a', 'a', 'unknown')]).get('a')).toEqual({ x: 0, y: 0, z: 0 });
    const layout = serviceLayout([
      service('a', 'constructor'),
      service('constructor', 'b'),
      service('b', 'a', 'unknown'),
      service('isolated'),
    ]);
    expect(layout.size).toBe(4);
    expect(layout.has('unknown')).toBe(false);
    expect(layout.has('isolated')).toBe(true);
    expect(new Set([...layout.values()].map(({ x, y }) => x + '/' + y)).size).toBe(4);
  });

  it('помещает цепочку, изолированные сервисы и плотный граф в компактную сетку', () => {
    const ids = Array.from({ length: 64 }, (_, index) => 'service-' + index);
    for (const members of [
      ids.map((id) => service(id)),
      ids.map((id) => service(id, ...ids)),
      ids.map((id, index) => service(id, ...ids.slice(index + 1, index + 2))),
    ]) {
      const points = [...serviceLayout(members).values()];
      expect(points).toHaveLength(ids.length);
      expect(new Set(points.map((p) => p.x)).size).toBe(8);
      expect(new Set(points.map((p) => p.y)).size).toBe(8);
    }
  });
});
