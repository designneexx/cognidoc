import { describe, expect, it } from 'vitest';
import { buildCategoryGraph, categoryNodeId, entityNodeId } from '../docs/categoryGraph';
import type { DocCategory, DocPage } from '../docs/doc';

/**
 * Граф категории проверяется на том, ради чего он существует: сущности своей
 * категории на экране, чужие — только как категория. Разница принципиальная:
 * без свёртки крупная категория утаскивала бы за собой весь проект.
 */

function category(name: string, nodes: { name: string; relPath: string; label?: string }[]) {
  return {
    name,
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
      description: `про ${node.name}`,
      relPath: node.relPath,
      fromLine: 1,
      toLine: 2,
      tags: [],
      ...(node.label ? { label: node.label } : {}),
    })),
  } as DocCategory;
}

type PageNode = {
  name: string;
  dependencies?: [string, string][];
  dependents?: [string, string][];
};

function page(relPath: string, nodes: PageNode[]) {
  return {
    relPath,
    name: relPath,
    title: relPath,
    groups: [],
    kind: 'mechanism',
    layer: 0,
    purpose: '',
    responsibilities: [],
    entities: [],
    nodes: nodes.map((node) => ({
      name: node.name,
      kind: 'функция',
      description: '',
      tags: [],
      relPath,
      fromLine: 1,
      toLine: 2,
      implementationDetails: '',
      dependencies: (node.dependencies ?? []).map(([depName, depPath]) => ({
        name: depName,
        relPath: depPath,
        fromLine: 1,
        toLine: 2,
        usages: [],
      })),
      dependents: (node.dependents ?? []).map(([depName, depPath]) => ({
        name: depName,
        relPath: depPath,
        fromLine: 1,
        toLine: 2,
        usages: [],
      })),
    })),
    presupposes: [],
    dependsOn: [],
    usedBy: [],
    externals: [],
    claims: [],
    connections: [],
    cycleWith: [],
  } as unknown as DocPage;
}

describe('граф категории', () => {
  const home = category('Домашняя', [
    { name: 'alpha', relPath: 'src/a.ts' },
    { name: 'beta', relPath: 'src/a.ts' },
  ]);

  const other = category('Чужая', [{ name: 'gamma', relPath: 'src/b.ts' }]);

  const pages = {
    'src/a.ts': page('src/a.ts', [
      {
        name: 'alpha',
        dependencies: [
          ['beta', 'src/a.ts'],
          ['gamma', 'src/b.ts'],
        ],
      },
      { name: 'beta' },
    ]),
    'src/b.ts': page('src/b.ts', [{ name: 'gamma' }]),
  };

  it('кладёт на граф только сущности своей категории', () => {
    const graph = buildCategoryGraph(home, [home, other], pages);
    const entities = graph.nodes.filter((node) => node.kind === 'entity');

    expect(entities.map((node) => node.name).sort()).toEqual(['alpha', 'beta']);
    expect(entities.map((node) => node.id)).toContain(entityNodeId('src/a.ts', 'alpha'));
  });

  it('схлопывает связь в чужую категорию до самой категории', () => {
    const graph = buildCategoryGraph(home, [home, other], pages);

    // Чужой сущности на графе нет — вместо неё узел категории.
    expect(graph.nodes.some((node) => node.id === entityNodeId('src/b.ts', 'gamma'))).toBe(false);
    expect(graph.nodes.some((node) => node.id === categoryNodeId('Чужая'))).toBe(true);

    expect(graph.edges).toContainEqual({
      id: `${entityNodeId('src/a.ts', 'alpha')}->${categoryNodeId('Чужая')}`,
      source: entityNodeId('src/a.ts', 'alpha'),
      target: categoryNodeId('Чужая'),
      kind: 'outer',
    });
    expect(graph.stats.outer).toBe(1);
  });

  it('различает внутреннюю связь от внешней', () => {
    const graph = buildCategoryGraph(home, [home, other], pages);
    const inner = graph.edges.filter((edge) => edge.kind === 'inner');

    expect(inner).toHaveLength(1);
    expect(inner[0]).toMatchObject({
      source: entityNodeId('src/a.ts', 'alpha'),
      target: entityNodeId('src/a.ts', 'beta'),
    });
  });

  it('не дублирует ребро при повторной связи и не рисует петлю', () => {
    const looped = {
      ...pages,
      'src/a.ts': page('src/a.ts', [
        {
          name: 'alpha',
          dependencies: [
            ['beta', 'src/a.ts'],
            ['alpha', 'src/a.ts'],
          ],
        },
        { name: 'beta' },
      ]),
    };
    const graph = buildCategoryGraph(home, [home, other], looped);
    const ids = graph.edges.map((edge) => edge.id);

    expect(new Set(ids).size).toBe(ids.length);
    expect(graph.edges.some((edge) => edge.source === edge.target)).toBe(false);
  });

  it('считает связи в части без категории, но не рисует их', () => {
    const orphan = {
      ...pages,
      'src/a.ts': page('src/a.ts', [
        { name: 'alpha', dependencies: [['nobody', 'src/z.ts']] },
        { name: 'beta' },
      ]),
    };
    const graph = buildCategoryGraph(home, [home, other], orphan);

    expect(graph.stats.unresolved).toBe(1);
    expect(graph.nodes.some((node) => node.id.includes('nobody'))).toBe(false);
  });

  it('показывает чужую категорию один раз, сколько бы связей в неё ни шло', () => {
    const many = {
      ...pages,
      'src/a.ts': page('src/a.ts', [
        { name: 'alpha', dependencies: [['gamma', 'src/b.ts']] },
        { name: 'beta', dependencies: [['gamma', 'src/b.ts']] },
      ]),
    };
    const graph = buildCategoryGraph(home, [home, other], many);
    const targets = graph.nodes.filter((node) => node.kind === 'category');

    expect(targets).toHaveLength(1);
    expect(graph.edges.filter((edge) => edge.kind === 'outer')).toHaveLength(2);
  });

  it('берёт смысловое имя для подписи, а исходное оставляет во второй строке', () => {
    const withLabel = category('Домашняя', [
      { name: 'alpha', relPath: 'src/a.ts', label: 'Проверяет утверждение' },
    ]);
    const graph = buildCategoryGraph(withLabel, [withLabel, other], pages);
    const node = graph.nodes.find((item) => item.name === 'alpha');

    expect(node?.label).toBe('Проверяет утверждение');
    expect(node?.sublabel).toBe('alpha');
  });
});

describe('граф категории — входящие связи', () => {
  /**
   * Страница должна отвечать на оба вопроса: «на что мы опираемся» и «кто
   * опирается на нас». На корпусе проекта вторых связей 1027 у 46 из 57
   * категорий — без них страница молчала бы о половине устройства.
   */
  const home = category('Домашняя', [{ name: 'alpha', relPath: 'src/a.ts' }]);
  const other = category('Чужая', [{ name: 'gamma', relPath: 'src/b.ts' }]);

  /** gamma объявила alpha среди своих зависимостей — значит, она на нас опирается. */
  const pages = {
    'src/a.ts': page('src/a.ts', [{ name: 'alpha' }]),
    'src/b.ts': page('src/b.ts', [{ name: 'gamma', dependencies: [['alpha', 'src/a.ts']] }]),
  };

  it('рисует входящую связь от категории к сущности, а не наоборот', () => {
    const graph = buildCategoryGraph(home, [home, other], pages);

    expect(graph.edges).toContainEqual({
      id: `${categoryNodeId('Чужая')}->${entityNodeId('src/a.ts', 'alpha')}`,
      source: categoryNodeId('Чужая'),
      target: entityNodeId('src/a.ts', 'alpha'),
      kind: 'incoming',
    });
    expect(graph.stats.incoming).toBe(1);
    expect(graph.stats.users).toBe(1);
  });

  it('помечает чужую категорию ролью пользователя', () => {
    const graph = buildCategoryGraph(home, [home, other], pages);
    const node = graph.nodes.find((item) => item.kind === 'category');

    expect(node?.role).toBe('user');
    expect(node?.sublabel).toContain('опирается на нас');
  });

  it('различает категорию, на которую опираемся, и категорию, которая опирается на нас', () => {
    const both = {
      'src/a.ts': page('src/a.ts', [{ name: 'alpha' }]),
      'src/b.ts': page('src/b.ts', [
        { name: 'gamma', dependencies: [['alpha', 'src/a.ts']] },
        { name: 'delta', dependencies: [['epsilon', 'src/c.ts']] },
      ]),
      'src/c.ts': page('src/c.ts', [{ name: 'epsilon' }]),
    };
    const ownsHome = category('Домашняя', [
      { name: 'alpha', relPath: 'src/a.ts' },
      { name: 'delta', relPath: 'src/b.ts' },
    ]);
    const ownsOther = category('Чужая', [
      { name: 'gamma', relPath: 'src/b.ts' },
      { name: 'epsilon', relPath: 'src/c.ts' },
    ]);

    const graph = buildCategoryGraph(ownsHome, [ownsHome, ownsOther], both);
    const node = graph.nodes.find((item) => item.id === categoryNodeId('Чужая'));

    // Одна и та же категория и опора, и пользователь — узел всё равно один.
    expect(graph.nodes.filter((item) => item.kind === 'category')).toHaveLength(1);
    expect(node?.role).toBe('both');
    expect(node?.sublabel).toContain('опираемся');
    expect(node?.sublabel).toContain('опирается на нас');
  });

  it('показывает чужую категорию одним узлом, даже если весь её вклад — одна связь', () => {
    /**
     * Две сущности одной чужой категории зависят от нашего `alpha`:
     * связей две, а узел категории один. Иначе на графе появились бы два
     * одинаковых узла с одним названием и читатель не понял бы, почему.
     */
    const twoUsers = {
      'src/a.ts': page('src/a.ts', [{ name: 'alpha' }]),
      'src/b.ts': page('src/b.ts', [
        { name: 'gamma', dependencies: [['alpha', 'src/a.ts']] },
        { name: 'delta', dependencies: [['alpha', 'src/a.ts']] },
      ]),
    };
    const owner = category('Чужая', [
      { name: 'gamma', relPath: 'src/b.ts' },
      { name: 'delta', relPath: 'src/b.ts' },
    ]);

    const graph = buildCategoryGraph(home, [home, owner], twoUsers);

    expect(graph.nodes.filter((node) => node.kind === 'category')).toHaveLength(1);
    expect(graph.edges.filter((edge) => edge.kind === 'incoming')).toHaveLength(1);
    expect(graph.stats.users).toBe(1);
  });

  it('не считает входящей связью зависимость между своими же сущностями', () => {
    const inner = {
      'src/a.ts': page('src/a.ts', [
        { name: 'alpha' },
        { name: 'beta', dependencies: [['alpha', 'src/a.ts']] },
      ]),
    };
    const twoOwn = category('Домашняя', [
      { name: 'alpha', relPath: 'src/a.ts' },
      { name: 'beta', relPath: 'src/a.ts' },
    ]);

    const graph = buildCategoryGraph(twoOwn, [twoOwn], inner);

    expect(graph.edges.filter((edge) => edge.kind === 'incoming')).toHaveLength(0);
    expect(graph.stats.users).toBe(0);
  });
});
