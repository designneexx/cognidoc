import { describe, expect, it } from 'vitest';
import { nodeKey } from '../system/emit/capabilities';
import { applyRelations } from '../system/orchestration/run/enrichment';
import { contextsOf, type Discovered } from '../system/orchestration/anatomy';
import { nodeOf, type SyntaxEntity } from '../syntax/entities';
import type { SymbolIndex } from '../system/being/symbolIndex';
import type {
  Being,
  DependencyGraph,
  EntityNode,
  EntityRelation,
  FileRepresentation,
} from '../types';

/**
 * Связи, найденные `dependenciesOf`/`dependentsOf`, должны попасть в поля
 * узла: иначе документация публикует пустые массивы, хотя разбор их нашёл.
 */

function node(): EntityNode {
  return {
    name: 'load',
    kind: 'функция',
    description: '',
    relPath: 'src/a.ts',
    fromLine: 1,
    toLine: 3,
    dependencies: [],
    dependents: [],
    declaration: '',
    selfDescriptveness: 0,
  };
}

function relation(name: string): EntityRelation {
  return {
    name,
    relPath: `src/${name}.ts`,
    fromLine: 1,
    toLine: 1,
    usages: [],
    declaration: '',
  };
}

describe('applyRelations', () => {
  it('переносит связи в узел по стабильному ключу', () => {
    const target = node();
    const discovered = [
      {
        representation: { nodes: [target] } as FileRepresentation,
        entities: [],
        what: 'src/a.ts',
      },
    ] as Discovered[];

    const contexts = new Map([
      [
        nodeKey(target),
        {
          key: nodeKey(target),
          usages: [],
          dependencies: [relation('dep')],
          dependents: [relation('consumer')],
        },
      ],
    ]);

    applyRelations(discovered, contexts);

    expect(target.dependencies.map((item) => item.name)).toEqual(['dep']);
    expect(target.dependents.map((item) => item.name)).toEqual(['consumer']);
  });

  it('не трогает узел без контекста и не путает одноимённые узлы', () => {
    const first = node();
    const second = { ...node(), relPath: 'src/b.ts' };
    const discovered = [
      {
        representation: { nodes: [first, second] } as FileRepresentation,
        entities: [],
        what: 'src/a.ts + src/b.ts',
      },
    ] as Discovered[];

    applyRelations(
      discovered,
      new Map([
        [
          nodeKey(first),
          {
            key: nodeKey(first),
            usages: [],
            dependencies: [relation('dep')],
            dependents: [],
          },
        ],
      ]),
    );

    expect(first.dependencies).toHaveLength(1);
    expect(second.dependencies).toEqual([]);
    expect(second.dependents).toEqual([]);
  });
});

/** Сущность кода: узел без описания, как его отдаёт разбор. */
function syntaxEntity(name: string, fromLine: number, toLine: number): SyntaxEntity {
  return {
    relPath: 'src/a.ts',
    key: `${name}@${fromLine}`,
    name,
    kind: 'функция',
    fromLine,
    toLine,
    declaration: `function ${name}() {}`,
    snippet: `function ${name}() {}`,
    incomplete: false,
  };
}

describe('связи из contextsOf', () => {
  it('контекст лежит под тем же ключом, по которому его ищет applyRelations', () => {
    const load = syntaxEntity('load', 1, 3);
    const helper = syntaxEntity('helper', 5, 7);

    const being = { files: [{ id: 'f1', relPath: 'src/a.ts' }] } as unknown as Being;
    const graph = {
      dependencies: new Map<string, string[]>(),
      dependents: new Map<string, string[]>(),
    } as unknown as DependencyGraph;
    const index = {
      usages: new Map([
        ['helper', [{ relPath: 'src/a.ts', line: 2, text: 'return helper();' }]],
        ['load', [{ relPath: 'src/a.ts', line: 6, text: 'load();' }]],
      ]),
    } as unknown as SymbolIndex;

    const discovered = [
      {
        representation: { relPaths: ['src/a.ts'] } as FileRepresentation,
        entities: [load, helper],
        what: 'src/a.ts',
      },
    ] as Discovered[];

    const contexts = contextsOf(discovered, { index, being, graph, usageLimit: 10 });
    const target = nodeOf(load, 'загружает');
    discovered[0].representation.nodes = [target];

    applyRelations(discovered, contexts);

    expect(target.dependencies.map((item) => item.name)).toEqual(['helper']);
    expect(target.dependents.map((item) => item.name)).toEqual(['helper']);
  });
});
