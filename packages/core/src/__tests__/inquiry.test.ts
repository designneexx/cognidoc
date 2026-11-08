import { afterEach, describe, expect, it } from 'vitest';
import { FileStore } from '../system/being/fileStore';
import { scanBeing } from '../system/being/fsScanner';
import { buildSymbolIndex } from '../system/being/symbolIndex';
import { buildDependencyGraph } from '../system/graph/importGraph';
import { computeTopology, indexComponentsByFile } from '../system/graph/topology';
import { gatherMaterials } from '../system/orchestration/inquiry';
import type { FileRepresentation } from '../types';
import { makeProject } from './fixture';

/**
 * Материалы под вопрос проверяются на настоящих файлах: выдержка — это
 * чтение диска по номеру строки, и подмена fs скрыла бы ровно ту ошибку,
 * ради которой проверка существует.
 */

let cleanup: (() => void) | null = null;

afterEach(() => {
  cleanup?.();
  cleanup = null;
});

function setup(files: Record<string, string>, focus: string) {
  const project = makeProject(files);
  cleanup = project.cleanup;

  const being = scanBeing(project.rootDir, { hardFileCharLimit: 400_000 });
  const store = new FileStore(24_000, 12_000);
  const { graph } = buildDependencyGraph(being, store);
  const topology = computeTopology(
    being.files.map((file) => file.id),
    graph,
  );
  const componentByFile = indexComponentsByFile(topology);
  const index = buildSymbolIndex(being, store, { usageLimit: 5 });

  const fileById = new Map(being.files.map((file) => [file.id, file]));
  const fileByPath = new Map(being.files.map((file) => [file.relPath, file]));
  const target = fileByPath.get(focus)!;
  const component = componentByFile.get(target.id)!;

  const representation = {
    componentId: component.id,
    relPaths: [focus],
    title: focus,
    purpose: '',
    responsibilities: [],
    entities: [],
    claims: [],
    confidence: 1,
    openQuestions: [],
  } as FileRepresentation;

  return (questions: string[], suggested?: string[]) =>
    gatherMaterials({
      component,
      representation,
      questions,
      ...(suggested ? { suggested } : {}),
      graph,
      fileById,
      fileByPath,
      componentByFile,
      representations: new Map(),
      index,
      store,
      excerptLines: 10,
      usageLimit: 5,
    });
}

describe('gatherMaterials — кандидаты из вопроса', () => {
  it('читает файл, названный в вопросе, даже если имени в тексте нет', () => {
    /**
     * Ровно тот случай, ради которого кандидаты добавлены: вопрос задан
     * словами («как хранятся настройки»), имени сущности в нём нет, и по
     * словам материалов не собрать. Адрес от Инженера ведёт прямо к ответу.
     */
    const gather = setup(
      {
        'src/main.ts': `import { load } from './settings';\nload();`,
        'src/settings.ts': 'export function load() {\n  return { mode: "dark" };\n}',
      },
      'src/main.ts',
    );

    const materials = gather(['как хранятся настройки'], ['src/settings.ts']);

    expect(materials.excerpts.map((item) => item.relPath)).toContain('src/settings.ts');
    expect(materials.excerpts.find((item) => item.relPath === 'src/settings.ts')?.why).toBe(
      'указано в вопросе',
    );
  });

  it('не читает выдуманный путь и не роняет сбор', () => {
    const gather = setup(
      {
        'src/main.ts': 'export const x = 1;',
      },
      'src/main.ts',
    );

    const materials = gather(['что-то'], ['src/never-existed.ts']);

    expect(materials.excerpts).toEqual([]);
  });

  it('не показывает собственный файл: он уже прочитан целиком', () => {
    const gather = setup(
      {
        'src/main.ts': 'export const x = 1;',
      },
      'src/main.ts',
    );

    const materials = gather(['что-то'], ['src/main.ts']);

    expect(materials.excerpts).toEqual([]);
  });

  it('без кандидатов работает по-старому: по именам из вопроса', () => {
    const gather = setup(
      {
        'src/main.ts': `import { computeTotal } from './math';\ncomputeTotal();`,
        'src/math.ts': 'export function computeTotal() {\n  return 42;\n}',
      },
      'src/main.ts',
    );

    const materials = gather(['что делает computeTotal']);

    expect(materials.excerpts.map((item) => item.relPath)).toContain('src/math.ts');
  });
});
