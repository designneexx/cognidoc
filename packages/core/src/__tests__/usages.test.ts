import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FileStore } from '../system/being/fileStore';
import { scanBeing } from '../system/being/fsScanner';
import { buildSymbolIndex } from '../system/being/symbolIndex';
import type { SymbolIndex } from '../system/being/symbolIndex';
import { buildDependencyGraph } from '../system/graph/importGraph';
import { dependenciesOf, dependentsOf, usagesOf } from '../system/graph/usages';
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

const CONSUMER_DEP = [
  "import { loadThing } from './declared';",
  '',
  'export function runThing() {',
  '  return loadThing();',
  '}',
  '',
].join('\n');
const CONSUMER_DEPENDENTS = [
  "import { loadThing } from './declared';",
  '',
  'export function runThing() {',
  '  return loadThing();',
  '}',
  '',
].join('\n');

// Ничего не импортирует, но содержит то же имя: ловушка для текстового поиска.
const STRANGER = ['export function other() {', '  return "loadThing";', '}', ''].join('\n');

/**
 * Реэкспорт через barrel: объявление достижимо не напрямую, а через модуль.
 * Такой потребитель законно использует сущность, но в `graph.dependents`
 * файла объявления его нет — он зависит от barrel, а не от `declared.ts`.
 */
const BARREL = ["export { loadThing } from './declared';", ''].join('\n');

const INDIRECT_CONSUMER = [
  "import { loadThing } from './barrel';",
  '',
  'export function runIndirectThing() {',
  '  return loadThing();',
  '}',
  '',
].join('\n');

function node(): EntityNode {
  return {
    name: 'loadThing',
    kind: 'функция',
    description: 'что-то загружает',
    relPath: 'src/declared.ts',
    fromLine: 1,
    toLine: 3,
    dependencies: [],
    dependents: [],
    declaration: 'function loadThing(): number;',
    selfDescriptveness: 1,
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
      'src/consumer-dep.ts': CONSUMER_DEP,
      'src/consumer-dependents.ts': CONSUMER_DEPENDENTS,
      'src/barrel.ts': BARREL,
      'src/indirect-consumer.ts': INDIRECT_CONSUMER,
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

  it('находит возможную зависимость внутри сущности', () => {
    const dependency = node();

    const consumer: EntityNode = {
      ...node(),
      name: 'runThing',
      relPath: 'src/consumer-dep.ts',
      fromLine: 3,
      toLine: 5,
    };

    const result = dependenciesOf(consumer, [consumer, dependency], index, being, graph);

    expect(result).toHaveLength(1);
    expect(result[0]?.entity.name).toBe('loadThing');
    expect(result[0]?.usages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ relPath: 'src/consumer-dep.ts', line: 4 }),
      ]),
    );
  });

  it('находит кто использует сущность', () => {
    const dependency = node(); // loadThing — цель поиска

    const consumer: EntityNode = {
      ...node(),
      name: 'runThing',
      relPath: 'src/consumer-dependents.ts',
      fromLine: 3,
      toLine: 5,
      declaration: 'function runThing() { return loadThing(); }',
    };

    const result = dependentsOf(dependency, [consumer], index, being, graph);

    expect(result).toHaveLength(1);
    expect(result[0]?.entity.name).toBe('runThing');
    expect(result[0]?.usages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          relPath: 'src/consumer-dependents.ts',
          line: 4,
        }),
      ]),
    );
  });

  it('не считает применением само объявление', () => {
    const inside = usagesOf(node(), index, being, graph, 10).filter(
      (usage) => usage.relPath === 'src/declared.ts' && usage.line <= 3,
    );

    expect(inside).toEqual([]);
  });

  it('находит использование через barrel-файл', () => {
    const dependency = node();
    const consumer: EntityNode = {
      ...node(),
      name: 'runIndirectThing',
      relPath: 'src/indirect-consumer.ts',
      fromLine: 3,
      toLine: 5,
      declaration: 'function runIndirectThing() { return loadThing(); }',
    };

    const result = dependentsOf(dependency, [consumer], index, being, graph);

    expect(result).toHaveLength(1);
    expect(result[0]?.usages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ relPath: 'src/indirect-consumer.ts', line: 4 }),
      ]),
    );
  });

  it('находит зависимость внутри сущности через barrel-файл', () => {
    const dependency = node();
    const consumer: EntityNode = {
      ...node(),
      name: 'runIndirectThing',
      relPath: 'src/indirect-consumer.ts',
      fromLine: 3,
      toLine: 5,
    };

    const result = dependenciesOf(consumer, [consumer, dependency], index, being, graph);

    expect(result).toHaveLength(1);
    expect(result[0]?.entity.name).toBe('loadThing');
    expect(result[0]?.usages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ relPath: 'src/indirect-consumer.ts', line: 4 }),
      ]),
    );
  });

  it('соблюдает ограничение на число мест', () => {
    expect(usagesOf(node(), index, being, graph, 1).length).toBeLessThanOrEqual(1);
  });
});
