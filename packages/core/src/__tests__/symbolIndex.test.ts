import { afterEach, describe, expect, it } from 'vitest';
import { FileStore } from '../system/being/fileStore';
import { scanBeing } from '../system/being/fsScanner';
import { buildSymbolIndex, identifiersIn } from '../system/being/symbolIndex';
import { makeProject } from './fixture';

/**
 * Индекс объявлений проверяется на границе «объявление или вызов».
 *
 * Граница не косметическая. Вызов, принятый за объявление, выпадает из списка
 * упоминаний: проход по использованиям отбрасывает строку, на которой имя
 * «объявлено». Так функция, которую действительно зовут, остаётся без единого
 * места использования — и документация честно показывает у неё пустые связи.
 *
 * Именно это случилось с `useScrollToNode`: строка `useScrollToNode(relPath, hash);`
 * считалась объявлением, и хук, вызываемый из `PageView`, выглядел никем
 * не используемым. На корпусе проекта так набралось 200 ложных объявлений
 * из 4390 — почти каждое давало пропавшую связь.
 */

let cleanup: (() => void) | null = null;

afterEach(() => {
  cleanup?.();
  cleanup = null;
});

function indexOf(files: Record<string, string>) {
  const project = makeProject(files);
  cleanup = project.cleanup;

  const being = scanBeing(project.rootDir, { hardFileCharLimit: 400_000 });
  const store = new FileStore(24_000, 12_000);

  return buildSymbolIndex(being, store, { usageLimit: 100 });
}

describe('индекс: объявление или вызов', () => {
  it('не считает вызов объявлением, а находит его упоминанием', () => {
    const index = indexOf({
      'src/hook.ts': [
        'export function useScrollToNode(relPath: string, hash: string): void {',
        '  window.scrollTo(0, 0);',
        '}',
      ].join('\n'),
      'src/view.ts': ['export function View() {', '  useScrollToNode(relPath, hash);', '}'].join(
        '\n',
      ),
    });

    const declarations = index.declarations.get('useScrollToNode') ?? [];
    const usages = index.usages.get('useScrollToNode') ?? [];

    // Объявление одно — настоящее, из hook.ts.
    expect(declarations).toHaveLength(1);
    expect(declarations[0]?.relPath).toBe('src/hook.ts');
    expect(declarations[0]?.line).toBe(1);

    // Вызов из view.ts попал в упоминания, а не в объявления.
    expect(usages.some((usage) => usage.relPath === 'src/view.ts' && usage.line === 2)).toBe(true);
  });

  it('сохраняет методы класса: у них после скобки тело или тип возврата', () => {
    const index = indexOf({
      'src/store.ts': [
        'export class Store {',
        '  load(a: string) {',
        '    return a;',
        '  }',
        '  chunk(b: string): string[] {',
        '    return [b];',
        '  }',
        '}',
      ].join('\n'),
    });

    expect(index.declarations.get('load')?.[0]?.relPath).toBe('src/store.ts');
    expect(index.declarations.get('chunk')?.[0]?.relPath).toBe('src/store.ts');
  });

  it('сохраняет поля класса', () => {
    const index = indexOf({
      'src/store.ts': [
        'export class Store {',
        '  private readonly cache = new Map();',
        '  private limit: number;',
        '}',
      ].join('\n'),
    });

    expect(index.declarations.has('cache')).toBe(true);
    expect(index.declarations.has('limit')).toBe(true);
  });

  it('не принимает за объявление вызов внутри функции', () => {
    const index = indexOf({
      'src/a.ts': [
        'export function run() {',
        '  doWork(1, 2);',
        '  other.map((x) => x);',
        '}',
      ].join('\n'),
    });

    expect(index.declarations.has('doWork')).toBe(false);
    expect(index.usages.get('doWork')?.length ?? 0).toBe(0);
  });

  it('различает стрелочную константу и присваивание вызова', () => {
    const index = indexOf({
      'src/a.ts': [
        'export const makeThing = (a: string) => a;',
        'function b() {',
        '  const parsed = JSON.parse(text);',
        '}',
      ].join('\n'),
    });

    // Стрелочная константа — объявление.
    expect(index.declarations.has('makeThing')).toBe(true);
    // `JSON.parse(...)` не объявляет `parse` — это вызов чужого метода.
    expect(index.declarations.has('parse')).toBe(false);
  });

  it('разбирает идентификаторы вопроса, не принимая ключевые слова', () => {
    expect(identifiersIn('как useScrollToNode связан с PageView')).toEqual([
      'useScrollToNode',
      'PageView',
    ]);
  });
});

describe('индекс: предел упоминаний', () => {
  /**
   * Предел действует на файл, а не на имя целиком.
   *
   * Прежде он был общим: первые N упоминаний имени в порядке обхода файлов.
   * Файл, до которого обход дошёл поздно, терял все свои упоминания — и тип,
   * объявленный в нём, оставался без зависимостей. На этом проекте терялось
   * 75% упоминаний, и `AnatomyInput` лишился всех пяти своих зависимостей,
   * хотя они лежат в его же объявлении.
   */
  const use = (name: string, times: number) => Array.from({ length: times }, () => name).join('\n');

  function limited(files: Record<string, string>, usageLimit: number) {
    const project = makeProject(files);
    cleanup = project.cleanup;

    const being = scanBeing(project.rootDir, { hardFileCharLimit: 400_000 });
    const store = new FileStore(24_000, 12_000);

    return buildSymbolIndex(being, store, { usageLimit });
  }

  it('сохраняет упоминания в каждом файле, а не только в первых по обходу', () => {
    const index = limited(
      {
        'a-first.ts': `export type Target = { a: string };\n${use('Target', 10)}`,
        'z-last.ts': `export type Target2 = Target;\nimport './a-first';\n${use('Target', 3)}`,
      },
      2,
    );

    const files = new Set((index.usages.get('Target') ?? []).map((usage) => usage.relPath));

    // Файл, обойдённый последним, свои упоминания сохранил.
    expect(files.has('z-last.ts')).toBe(true);
  });

  it('не даёт одному файлу занять весь предел', () => {
    const index = limited(
      {
        'src/decl.ts': 'export type Target = { a: string };',
        'src/loud.ts': use('Target', 50),
      },
      3,
    );

    const inLoud = (index.usages.get('Target') ?? []).filter(
      (usage) => usage.relPath === 'src/loud.ts',
    );

    expect(inLoud.length).toBeLessThanOrEqual(3);
  });

  it('сохраняет строки объявления как упоминания: без них у типа пустые зависимости', () => {
    const index = limited(
      {
        'src/types.ts': 'export type Being = { id: string };\nexport type Node = { id: string };',
        'src/anatomy.ts': [
          'export type AnatomyInput = {',
          '  being: Being;',
          '  node: Node;',
          '};',
        ].join('\n'),
      },
      6,
    );

    const lines = (index.usages.get('Being') ?? [])
      .filter((usage) => usage.relPath === 'src/anatomy.ts')
      .map((usage) => usage.line);

    expect(lines).toContain(2);
  });
});
