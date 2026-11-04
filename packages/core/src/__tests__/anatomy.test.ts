import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FileStore } from '../system/being/fileStore';
import { scanBeing } from '../system/being/fsScanner';
import { acceptNodes } from '../system/orchestration/anatomy';
import type { Being, EntityNode } from '../types';
import { makeProject } from './fixture';

/**
 * Отсев выдуманных сущностей — единственное, что отделяет разбор на узлы
 * от правдоподобной прозы: узел с описанием выглядит знанием независимо от
 * того, есть ли в коде то, что он описывает.
 */

const SOURCE = [
  'export function load() {', // 1
  '  return null;', // 2
  '}', // 3
  '', // 4
  'export const LIMIT = 10;', // 5
  '', // 6
].join('\n');

function node(partial: Partial<EntityNode> = {}): EntityNode {
  return {
    name: 'load',
    kind: 'функция',
    description: 'читает и отдаёт содержимое',
    relPath: 'src/store.ts',
    fromLine: 1,
    toLine: 3,
    dependencies: [],
    dependents: [],
    declaration: 'function load(): unknown;',
    selfDescriptveness: 1,
    ...partial,
  };
}

describe('acceptNodes', () => {
  let project: { rootDir: string; cleanup: () => void };
  let being: Being;
  let store: FileStore;
  let keep: (nodes: EntityNode[]) => string[];

  beforeEach(() => {
    project = makeProject({ 'src/store.ts': SOURCE });
    being = scanBeing(project.rootDir, { hardFileCharLimit: 400_000 });
    store = new FileStore(24_000, 12_000);

    keep = (nodes) => acceptNodes(nodes, being, store, ['src/store.ts']).map((item) => item.name);
  });

  afterEach(() => project.cleanup());

  it('пропускает сущность, которая в указанных строках действительно есть', () => {
    expect(keep([node()])).toEqual(['load']);
  });

  it('отбрасывает сущность, которой в указанных строках нет', () => {
    expect(keep([node({ name: 'saveEverything' })])).toEqual([]);
  });

  it('отбрасывает ссылку на строки за пределами файла', () => {
    expect(keep([node({ fromLine: 500, toLine: 600 })])).toEqual([]);
  });

  it('отбрасывает ссылку на файл, которого в компоненте нет', () => {
    expect(keep([node({ relPath: 'src/other.ts' })])).toEqual([]);
  });

  it('выдуманная сущность не утягивает за собой настоящие', () => {
    const kept = keep([
      node(),
      node({ name: 'LIMIT', kind: 'константа', fromLine: 5, toLine: 5 }),
      node({ name: 'nonexistent' }),
    ]);

    expect(kept).toEqual(['load', 'LIMIT']);
  });
});
