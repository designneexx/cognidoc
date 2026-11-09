import { describe, expect, it } from 'vitest';
import type { CategoryGraph, GraphEdge } from '../docs/categoryGraph';
import { assignPorts, handleId, portOffset, portsOf } from '../docs/graphPorts';

/**
 * Порты проверяются на главном свойстве: у каждой связи своя точка.
 *
 * Одна входная точка на десять линий — та же ошибка, что один цвет на всё:
 * линии сливаются в одну, и читатель видит одну связь там, где их десять.
 */

function graph(edges: GraphEdge[]): CategoryGraph {
  return {
    nodes: [],
    edges,
    stats: {
      entities: 0,
      dependencies: 0,
      users: 0,
      inner: 0,
      outer: 0,
      incoming: 0,
      unresolved: 0,
    },
  };
}

const edge = (id: string, source: string, target: string): GraphEdge => ({
  id,
  source,
  target,
  kind: 'inner',
});

describe('порты рёбер', () => {
  it('даёт каждой входящей линии свой номер порта у одного узла', () => {
    const ports = assignPorts(
      graph([edge('a', 'x', 'hub'), edge('b', 'y', 'hub'), edge('c', 'z', 'hub')]),
    );

    const targets = ['a', 'b', 'c'].map((id) => ports.edges.get(id)?.targetHandle);

    expect(new Set(targets).size).toBe(3);
    expect(targets).toEqual([handleId('in', 0), handleId('in', 1), handleId('in', 2)]);
  });

  it('даёт каждой исходящей линии свой номер порта у источника', () => {
    const ports = assignPorts(graph([edge('a', 'hub', 'x'), edge('b', 'hub', 'y')]));

    expect(ports.edges.get('a')?.sourceHandle).toBe(handleId('out', 0));
    expect(ports.edges.get('b')?.sourceHandle).toBe(handleId('out', 1));
  });

  it('устойчив к порядку рёбер: порт зависит от идентификатора, а не от позиции', () => {
    const forward = assignPorts(graph([edge('a', 'x', 'hub'), edge('b', 'y', 'hub')]));
    const backward = assignPorts(graph([edge('b', 'y', 'hub'), edge('a', 'x', 'hub')]));

    expect([...forward.edges]).toEqual([...backward.edges]);
  });

  it('считает оба конца: у узла в середине свои порты с обеих сторон', () => {
    const ports = assignPorts(graph([edge('a', 'x', 'hub'), edge('b', 'hub', 'y')]));

    expect(ports.incoming.get('hub')).toBe(1);
    expect(ports.outgoing.get('hub')).toBe(1);
  });

  it('всегда даёт хотя бы один порт: ребру некуда подключиться иначе', () => {
    expect(portsOf(undefined)).toBe(1);
    expect(portsOf(0)).toBe(1);
    expect(portsOf(3)).toBe(3);
  });

  it('раскладывает порты равномерно и не по краям', () => {
    // Один порт — по центру: прижимать его к краю незачем.
    expect(portOffset(0, 1)).toBe('50%');

    // Два порта — на трети и двух третях: края свободны.
    const two = [portOffset(0, 2), portOffset(1, 2)].map((value) => Number.parseFloat(value));

    expect(two[0]).toBeCloseTo(33.33, 1);
    expect(two[1]).toBeCloseTo(66.67, 1);
  });
});
