import { describe, expect, it } from 'vitest';
import { nodeKey } from '../system/emit/capabilities';
import type { AnatomyRolesContext } from '../system/orchestration/anatomy';
import {
  layerIndexOf,
  orderByLayers,
  remember,
  runInLayers,
  withKnown,
  type RelationFacts,
} from '../system/orchestration/layers';
import type { EntityNode, Topology } from '../types';

/**
 * Порядок слоёв — часть контракта `detail`: зависимость обязана быть
 * объяснена раньше того, кто на неё опирается, а соседи по слою не видят
 * работы друг друга. Цикл уже свёрнут топологией в одну компоненту, поэтому
 * его участники попадают в один слой и готовых описаний не получают.
 */

type Relation = EntityNode['dependencies'][number] & {
  description?: string;
  detail?: string;
};

function relation(name: string, relPath = 'src/dep.ts'): Relation {
  return { name, relPath, fromLine: 1, toLine: 2, declaration: `${name}()`, usages: [] };
}

function context(key: string, dependencies: Relation[]): AnatomyRolesContext {
  return { key, usages: [], dependencies, dependents: [] };
}

function node(name: string, description: string, detail?: string): EntityNode {
  return {
    name,
    kind: 'функция',
    description,
    ...(detail ? { detail } : {}),
    relPath: 'src/a.ts',
    fromLine: 1,
    toLine: 2,
    declaration: `${name}()`,
    selfDescriptveness: 0,
    dependencies: [],
    dependents: [],
  };
}

describe('orderByLayers', () => {
  const layerOf = (item: { layer?: number }) => item.layer;

  it('ставит слой зависимостей раньше зависящего', () => {
    const ordered = orderByLayers([{ layer: 1 }, { layer: 0 }], layerOf);

    expect(ordered).toEqual([[{ layer: 0 }], [{ layer: 1 }]]);
  });

  it('держит элементы одного слоя в одном вызове', () => {
    const ordered = orderByLayers([{ layer: 0 }, { layer: 1 }, { layer: 0 }], layerOf);

    expect(ordered[0]).toHaveLength(2);
    expect(ordered[1]).toHaveLength(1);
  });

  it('компоненту без известного слоя отправляет первым: готовых ролей у неё нет', () => {
    const ordered = orderByLayers([{ layer: 0 }, {}], layerOf);

    expect(ordered[0]).toEqual([{ layer: 0 }, {}]);
  });
});

describe('layerIndexOf', () => {
  it('даёт индекс слоя по компоненте', () => {
    const topology: Topology = {
      components: [],
      layers: [
        [{ id: 'core', fileIds: [], isCycle: false }],
        [{ id: 'app', fileIds: [], isCycle: false }],
      ],
    };

    expect(layerIndexOf(topology).get('core')).toBe(0);
    expect(layerIndexOf(topology).get('app')).toBe(1);
  });
});

describe('runInLayers', () => {
  it('следующий слой видит только завершённые, соседи по слою — ничего', async () => {
    const seen = new Map<string, string[]>();
    const known = new Set<string>();

    await runInLayers([['a', 'b'], ['app']], async (layer) => {
      for (const item of layer) seen.set(item, [...known]);
      if (layer.includes('a')) known.add('a');
      if (layer.includes('b')) known.add('b');
    });

    expect(seen.get('app')).toEqual(['a', 'b']);
    expect(seen.get('a')).toEqual([]);
    expect(seen.get('b')).toEqual([]);
  });
});

describe('withKnown', () => {
  it('подставляет роль зависимости из предыдущего слоя', () => {
    const helper = relation('helper');
    const contexts = new Map([['src/a.ts#run:1-3', context('src/a.ts#run:1-3', [helper])]]);
    const facts = new Map<string, RelationFacts>([
      [nodeKey(helper), { description: 'коротко', detail: 'её зовут все' }],
    ]);

    const enriched = withKnown(contexts, facts);
    const dependency = enriched.get('src/a.ts#run:1-3')!.dependencies[0]! as Relation;

    expect(dependency.detail).toBe('её зовут все');
    expect(dependency.description).toBe('коротко');
  });

  it('не подменяет уже написанное краткое описание ролью', () => {
    const helper = { ...relation('helper'), description: 'своё описание' };
    const contexts = new Map([['k', context('k', [helper])]]);
    const facts = new Map<string, RelationFacts>([
      [nodeKey(helper), { description: 'чужое описание', detail: 'роль' }],
    ]);

    const dependency = withKnown(contexts, facts).get('k')!.dependencies[0]! as Relation;

    expect(dependency.description).toBe('своё описание');
    expect(dependency.detail).toBe('роль');
  });

  it('оставляет связь нетронутой, если о соседе ещё ничего не известно', () => {
    const helper = relation('helper');
    const contexts = new Map([['k', context('k', [helper])]]);

    const dependency = withKnown(contexts, new Map()).get('k')!.dependencies[0]!;

    expect(dependency).toBe(helper);
  });
});

describe('remember', () => {
  it('запоминает описание и роль по ключу узла', () => {
    const known = new Map<string, RelationFacts>();
    const withDetail = node('run', 'запускает', 'её ждут все');
    const descriptionOnly = { ...node('load', 'загружает'), relPath: 'src/b.ts' };

    remember([withDetail, descriptionOnly], known);

    expect(known.get(nodeKey(withDetail))).toEqual({
      description: 'запускает',
      detail: 'её ждут все',
    });
    expect(known.get(nodeKey(descriptionOnly))).toEqual({ description: 'загружает' });
  });
});
