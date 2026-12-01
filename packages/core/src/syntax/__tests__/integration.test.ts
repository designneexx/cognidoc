import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeProject } from '../../__tests__/fixture';
import { FileStore } from '../../system/being/fileStore';
import { scanBeing } from '../../system/being/fsScanner';
import { methodsOf } from '../../system/being/methods';
import { extractImportsDetailed } from '../../system/graph/adapters';
import { buildDependencyGraph } from '../../system/graph/importGraph';
import type { Being } from '../../types';
import { entitiesOf } from '../entities';
import { createSyntaxIndex } from '../index';

/**
 * Интеграция синтаксического слоя: один разбор на прогон, сущности вместе
 * с методами, импорты со статусом и рёбра графа только по реальным файлам.
 */

const INDEX = [
  'import { helper } from "./util";',
  'const note = "import x from \'./fake\'";',
  'export class Bench {',
  '  run() { helper(); }',
  '}',
].join('\n');

const UTIL = 'export function helper(): void {}\n';
const BROKEN = '<<< ??? >>>';

describe('интеграция Tree-sitter', () => {
  let project: { rootDir: string; cleanup: () => void };
  let being: Being;
  let store: FileStore;

  beforeEach(() => {
    project = makeProject({
      'src/index.ts': INDEX,
      'src/util.ts': UTIL,
      'src/broken.ts': BROKEN,
    });
    being = scanBeing(project.rootDir, { hardFileCharLimit: 400_000 });
    store = new FileStore(24_000, 12_000);
  });

  afterEach(() => project.cleanup());

  function file(relPath: string) {
    const found = being.files.find((item) => item.relPath === relPath);
    if (!found) throw new Error(`нет файла ${relPath}`);

    return found;
  }

  it('находит сущности и методы, не теряя класс', () => {
    const index = createSyntaxIndex();
    const entities = entitiesOf({ files: being.files, store, index });

    expect(entities.map((item) => `${item.owner ?? '-'}.${item.name}`).sort()).toEqual(
      ['-.Bench', '-.helper', '-.note', 'Bench.run'].sort(),
    );
    expect(entities.every((item) => item.incomplete === false)).toBe(true);
  });

  it('разбирает файл один раз на прогон', () => {
    const index = createSyntaxIndex();
    const target = file('src/index.ts');
    const content = store.load(target)?.content ?? '';

    const first = index.get(target, content);
    const second = index.get(target, content);

    expect(second).toBe(first);
    expect(index.stats().parsed).toBe(1);
  });

  it('отдаёт методы класса из того же разбора', () => {
    const index = createSyntaxIndex();
    const entities = entitiesOf({ files: [file('src/index.ts')], store, index });
    const bench = entities.find((item) => item.name === 'Bench');

    expect(bench).toMatchObject({ kind: 'класс', fromLine: 3, toLine: 5 });

    const nodes = [
      {
        name: 'Bench',
        kind: 'класс',
        description: 'класс',
        relPath: 'src/index.ts',
        fromLine: 3,
        toLine: 5,
        declaration: 'class Bench',
        selfDescriptveness: 0,
        dependencies: [],
        dependents: [],
      },
    ];

    expect(methodsOf(nodes, being, store, index).map((item) => item.name)).toEqual(['run']);
  });

  it('не превращает текст в строке в импорт и сообщает статус', () => {
    const target = file('src/index.ts');
    const extracted = extractImportsDetailed(target, store.load(target)?.content ?? '');

    expect(extracted.status).toBe('ok');
    expect(extracted.imports).toEqual([{ specifier: './util', kind: 'relative' }]);
  });

  it('строит ребро только по существующему файлу и считает сбои разбора', () => {
    const index = createSyntaxIndex();
    const { graph, stats } = buildDependencyGraph(being, store, index);
    const from = file('src/index.ts').id;
    const to = file('src/util.ts').id;

    expect(graph.edges).toContainEqual(expect.objectContaining({ from, to, status: 'resolved' }));
    expect(stats.parseFailed).toBeGreaterThanOrEqual(1);
  });
});
