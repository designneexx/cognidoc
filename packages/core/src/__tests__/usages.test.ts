import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FileStore } from '../system/being/fileStore';
import { scanBeing } from '../system/being/fsScanner';
import { buildSymbolIndex } from '../system/being/symbolIndex';
import type { SymbolIndex } from '../system/being/symbolIndex';
import { buildDependencyGraph } from '../system/graph/importGraph';
import { usagesOf } from '../system/graph/usages';
import type { Being, DependencyGraph, EntityNode } from '../types';
import { makeProject } from './fixture';

/**
 * Отсев по графу — единственное, что отделяет поиск использований от
 * текстового grep по имени. Без него одноимённая сущность в несвязанном
 * файле попадает в документацию как место применения, и читатель идёт
 * смотреть код, которого там нет.
 */

const DECLARED = ['export function loadThing() {', '  return 1;', '}', ''].join('\n');

// Импортирует объявление и действительно его зовёт.
const CONSUMER = [
  "import { loadThing } from './declared';",
  '',
  'export const x = loadThing();',
  '',
].join('\n');

// Ничего не импортирует, но содержит то же имя: ловушка для текстового поиска.
const STRANGER = ['export function other() {', '  return "loadThing";', '}', ''].join('\n');

function node(): EntityNode {
  return {
    name: 'loadThing',
    kind: 'функция',
    description: 'что-то загружает',
    relPath: 'src/declared.ts',
    fromLine: 1,
    toLine: 3,
  };
}

describe('usagesOf', () => {
  let project: { rootDir: string; cleanup: () => void };
  let being: Being;
  let graph: DependencyGraph;
  let index: SymbolIndex;

  beforeEach(() => {
    project = makeProject({
      'src/declared.ts': DECLARED,
      'src/consumer.ts': CONSUMER,
      'src/stranger.ts': STRANGER,
    });

    being = scanBeing(project.rootDir, { hardFileCharLimit: 400_000 });
    const store = new FileStore(24_000, 12_000);
    graph = buildDependencyGraph(being, store).graph;
    index = buildSymbolIndex(being, store, { usageLimit: 50 });
  });

  afterEach(() => project.cleanup());

  it('находит применение в файле, который действительно импортирует объявление', () => {
    const paths = usagesOf(node(), index, being, graph, 10).map((usage) => usage.relPath);

    expect(paths).toContain('src/consumer.ts');
  });

  it('не считает применением тёзку из файла, который ничего не импортирует', () => {
    const paths = usagesOf(node(), index, being, graph, 10).map((usage) => usage.relPath);

    expect(paths).not.toContain('src/stranger.ts');
  });

  it('не считает применением само объявление', () => {
    const inside = usagesOf(node(), index, being, graph, 10).filter(
      (usage) => usage.relPath === 'src/declared.ts' && usage.line <= 3,
    );

    expect(inside).toEqual([]);
  });

  it('соблюдает ограничение на число мест', () => {
    expect(usagesOf(node(), index, being, graph, 1).length).toBeLessThanOrEqual(1);
  });
});
