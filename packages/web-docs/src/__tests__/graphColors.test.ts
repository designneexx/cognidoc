import { describe, expect, it } from 'vitest';
import { buildCategoryGraph, type CategoryGraph } from '../docs/categoryGraph';
import { colorAt, ENTITY_COLORS, paintSources } from '../docs/graphColors';

/**
 * Раскраска проверяется на двух свойствах, ради которых она существует:
 * цвет у сущности устойчив и соседние источники не сливаются в один цвет.
 */

function graph(nodes: { name: string; relPath: string }[]): CategoryGraph {
  const category = {
    name: 'Домашняя',
    rationale: '',
    children: [],
    summary: '',
    keyPoints: [],
    constraints: [],
    parts: [],
    coveredParts: [],
    nodes: nodes.map((node, index) => ({
      key: `${node.relPath}#${index}`,
      name: node.name,
      kind: 'функция',
      description: '',
      relPath: node.relPath,
      fromLine: 1,
      toLine: 2,
      tags: [],
    })),
  } as never;

  return buildCategoryGraph(category, [category], {});
}

describe('раскраска источников', () => {
  it('даёт каждой сущности свой цвет, пока палитра не исчерпана', () => {
    const value = graph(
      Array.from({ length: ENTITY_COLORS.length }, (_, index) => ({
        name: `fn${index}`,
        relPath: 'src/a.ts',
      })),
    );
    const paint = paintSources(value);
    const colors = [...paint.values()];

    expect(new Set(colors).size).toBe(ENTITY_COLORS.length);
  });

  it('не выдаёт цвет узлам категорий: у них уже есть роль в начертании', () => {
    const value = graph([{ name: 'only', relPath: 'src/a.ts' }]);
    const paint = paintSources(value);

    for (const node of value.nodes) {
      if (node.kind === 'category') expect(paint.has(node.id)).toBe(false);
    }
  });

  it('устойчив: повторный вызов даёт те же цвета', () => {
    const value = graph([
      { name: 'a', relPath: 'src/a.ts' },
      { name: 'b', relPath: 'src/a.ts' },
    ]);

    expect([...paintSources(value)]).toEqual([...paintSources(value)]);
  });

  it('зацикливается по палитре, а не падает на большом графе', () => {
    const value = graph(
      Array.from({ length: ENTITY_COLORS.length * 3 }, (_, index) => ({
        name: `fn${index}`,
        relPath: 'src/a.ts',
      })),
    );

    expect(paintSources(value).size).toBe(ENTITY_COLORS.length * 3);
    expect(colorAt(ENTITY_COLORS.length)).toBe(ENTITY_COLORS[0]);
  });
});
