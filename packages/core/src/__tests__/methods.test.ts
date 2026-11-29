import { describe, expect, it } from 'vitest';
import { methodNodesIn } from '../system/being/methods';
import type { EntityNode } from '../types';

/**
 * Методы ищутся по коду, поэтому тест держит ровно те случаи, где регулярка
 * ошибается: вызов `this.run()`, управляющая конструкция и локальная функция.
 */

const BENCH = [
  'export class Bench {',
  '  async start() {',
  '    this.run();',
  '  }',
  '',
  '  run(): void {',
  '    const task = new Task();',
  '    task.run();',
  '  }',
  '}',
];

function node(name: string, fromLine: number): EntityNode {
  return {
    name,
    owner: 'Bench',
    kind: 'метод',
    description: 'уже описано',
    relPath: 'src/bench.ts',
    fromLine,
    toLine: fromLine + 1,
    declaration: `${name}()`,
    selfDescriptveness: 0,
    dependencies: [],
    dependents: [],
  };
}

describe('методы класса', () => {
  it('находит объявления, но не вызовы и не управляющие конструкции', () => {
    const nodes = methodNodesIn('src/bench.ts', 'Bench', BENCH, 1, 10, []);

    expect(nodes.map((item) => item.name)).toEqual(['start', 'run']);
    expect(nodes[1]).toMatchObject({
      owner: 'Bench',
      kind: 'метод',
      fromLine: 6,
      toLine: 9,
    });
  });

  it('не дублирует метод, который уже описан', () => {
    const nodes = methodNodesIn('src/bench.ts', 'Bench', BENCH, 1, 10, [node('run', 6)]);

    expect(nodes.map((item) => item.name)).toEqual(['start']);
  });

  it('видит стрелочное поле и не берёт локальную функцию', () => {
    const source = [
      'export class Task {',
      '  run = async () => {',
      '    const fn = () => {',
      '      return 1;',
      '    };',
      '    return fn();',
      '  };',
      '}',
    ];
    const nodes = methodNodesIn('src/task.ts', 'Task', source, 1, 8, []);

    expect(nodes.map((item) => item.name)).toEqual(['run']);
    expect(nodes[0]).toMatchObject({ fromLine: 2, toLine: 7 });
  });

  it('видит модификаторы и геттер', () => {
    const source = [
      'export class Store {',
      '  private static async load(): Promise<void> {',
      '    return;',
      '  }',
      '  get value(): number {',
      '    return 1;',
      '  }',
      '}',
    ];
    const nodes = methodNodesIn('src/store.ts', 'Store', source, 1, 8, []);

    expect(nodes.map((item) => item.name)).toEqual(['load', 'value']);
  });
});
