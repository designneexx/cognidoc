import { describe, it, expect, afterEach } from 'vitest';
import { FileStore } from '../system/being/fileStore';
import { scanBeing } from '../system/being/fsScanner';
import { extractImports } from '../system/graph/adapters';
import { buildDependencyGraph } from '../system/graph/importGraph';
import type { Being, DependencyGraph, FileNode } from '../types';
import { makeProject } from './fixture';

let cleanup: (() => void) | null = null;

afterEach(() => {
  cleanup?.();
  cleanup = null;
});

function build(files: Record<string, string>): {
  being: Being;
  graph: DependencyGraph;
  pathOf: (id: string) => string;
  depsOf: (relPath: string) => string[];
} {
  const project = makeProject(files);
  cleanup = project.cleanup;

  const being = scanBeing(project.rootDir, { hardFileCharLimit: 400_000 });
  const store = new FileStore(24_000, 12_000);
  const { graph } = buildDependencyGraph(being, store);

  const byId = new Map(being.files.map((file) => [file.id, file]));
  const byPath = new Map(being.files.map((file) => [file.relPath, file]));

  return {
    being,
    graph,
    pathOf: (id) => byId.get(id)?.relPath ?? id,
    depsOf: (relPath) => {
      const node = byPath.get(relPath) as FileNode | undefined;
      if (!node) throw new Error(`нет файла ${relPath}`);
      return [...(graph.dependencies.get(node.id) ?? [])]
        .map((id) => byId.get(id)?.relPath ?? id)
        .sort();
    },
  };
}

describe('buildDependencyGraph — резолвинг', () => {
  it('разрешает относительный импорт без расширения', () => {
    const { depsOf } = build({
      'src/main.ts': `import { scan } from './core/scanner';\nscan();`,
      'src/core/scanner.ts': 'export const scan = () => {};',
    });

    expect(depsOf('src/main.ts')).toEqual(['src/core/scanner.ts']);
  });

  it('разрешает импорт каталога через index', () => {
    const { depsOf } = build({
      'src/main.ts': `import { a } from './lib';`,
      'src/lib/index.ts': 'export const a = 1;',
    });

    expect(depsOf('src/main.ts')).toEqual(['src/lib/index.ts']);
  });

  it('разрешает подъём по ../', () => {
    const { depsOf } = build({
      'src/core/deep/thing.ts': `import { t } from '../../types';`,
      'src/types.ts': 'export type t = 1;',
    });

    expect(depsOf('src/core/deep/thing.ts')).toEqual(['src/types.ts']);
  });

  it('считает внешним то, чего в проекте нет, и ребра не создаёт', () => {
    const { depsOf, graph, being } = build({
      'src/main.ts': `import OpenAI from 'openai';\nimport { x } from './local';`,
      'src/local.ts': 'export const x = 1;',
    });

    expect(depsOf('src/main.ts')).toEqual(['src/local.ts']);

    const main = being.files.find((file) => file.relPath === 'src/main.ts')!;
    expect(graph.externals.get(main.id)).toEqual(['openai']);
  });

  it('НЕ создаёт рёбер к несуществующим файлам', () => {
    // Главная регрессия. Прежний прогон породил ссылки на lerna.json
    // и src/utils/scanner.ts, которых в проекте не было ни одного.
    const { graph, pathOf, being } = build({
      'src/main.ts': `import { s } from './utils/scanner';\nimport x from '../../../etc/passwd';`,
    });

    // Теперь unresolved импорты создают рёбра со статусом 'unresolved'
    expect(graph.edges.length).toBeGreaterThan(0);
    const unresolvedEdges = graph.edges.filter((e) => e.status === 'unresolved');
    expect(unresolvedEdges.length).toBe(2);

    // Но resolved рёбра идут только в существующие файлы
    const existing = new Set(being.files.map((file) => file.relPath));
    const resolvedEdges = graph.edges.filter((e) => e.status === 'resolved');
    for (const edge of resolvedEdges) {
      expect(existing.has(pathOf(edge.to))).toBe(true);
    }
  });

  it('не принимает закомментированный импорт за настоящий', () => {
    const { depsOf } = build({
      'src/main.ts': [
        `import { real } from './real';`,
        `// import { ghost } from './ghost';`,
        `/* import { phantom } from './phantom'; */`,
      ].join('\n'),
      'src/real.ts': 'export const real = 1;',
      'src/ghost.ts': 'export const ghost = 1;',
      'src/phantom.ts': 'export const phantom = 1;',
    });

    expect(depsOf('src/main.ts')).toEqual(['src/real.ts']);
  });

  it('ловит require, export from и динамический import', () => {
    const { depsOf } = build({
      'src/main.ts': [
        `const a = require('./a');`,
        `export { b } from './b';`,
        `const c = await import('./c');`,
      ].join('\n'),
      'src/a.js': 'module.exports = 1;',
      'src/b.ts': 'export const b = 1;',
      'src/c.ts': 'export const c = 1;',
    });

    expect(depsOf('src/main.ts')).toEqual(['src/a.js', 'src/b.ts', 'src/c.ts']);
  });

  it('строит обратные рёбра', () => {
    const { graph, being, pathOf } = build({
      'src/main.ts': `import './shared';`,
      'src/other.ts': `import './shared';`,
      'src/shared.ts': 'export const s = 1;',
    });

    const shared = being.files.find((file) => file.relPath === 'src/shared.ts')!;
    const dependents = [...(graph.dependents.get(shared.id) ?? [])].map(pathOf).sort();

    expect(dependents).toEqual(['src/main.ts', 'src/other.ts']);
  });

  it('замыкает цикл, а не теряет одно из рёбер', () => {
    const { depsOf } = build({
      'src/a.ts': `import './b';`,
      'src/b.ts': `import './a';`,
    });

    expect(depsOf('src/a.ts')).toEqual(['src/b.ts']);
    expect(depsOf('src/b.ts')).toEqual(['src/a.ts']);
  });
});

describe('buildDependencyGraph — другие языки', () => {
  it('python: относительный и пакетный импорт', () => {
    const { depsOf } = build({
      'app/main.py': 'from .helpers import run\nimport os\n',
      'app/helpers.py': 'def run(): pass\n',
    });

    expect(depsOf('app/main.py')).toEqual(['app/helpers.py']);
  });

  it('go: импорт пакета связывает с файлами каталога', () => {
    const { depsOf } = build({
      'cmd/main.go': 'package main\n\nimport (\n\t"fmt"\n\t"example.com/app/internal/scan"\n)\n',
      'internal/scan/scan.go': 'package scan\n',
    });

    expect(depsOf('cmd/main.go')).toEqual(['internal/scan/scan.go']);
  });

  it('java: точечный импорт кладётся на путь', () => {
    const { depsOf } = build({
      'src/com/acme/App.java': 'import com.acme.core.Engine;\n\nclass App {}\n',
      'src/com/acme/core/Engine.java': 'package com.acme.core;\n\nclass Engine {}\n',
    });

    expect(depsOf('src/com/acme/App.java')).toEqual(['src/com/acme/core/Engine.java']);
  });
});

describe('buildDependencyGraph — пакеты монорепо', () => {
  /**
   * Главная регрессия монорепо: `import { x } from '@cognidoc/apply'` —
   * не внешняя зависимость, а соседний каталог с собственным манифестом.
   * Прежде граф получал ноль межпакетных рёбер, и части одного проекта
   * выглядели как отдельные программы.
   */
  it('разрешает импорт пакета через его манифест', () => {
    const { depsOf } = build({
      'packages/app/package.json': JSON.stringify({
        name: '@acme/app',
        main: 'src/index.ts',
      }),
      'packages/core/package.json': JSON.stringify({
        name: '@acme/core',
        main: 'src/index.ts',
      }),
      'packages/app/src/index.ts': `import { run } from '@acme/core';\nrun();`,
      'packages/core/src/index.ts': 'export const run = () => {};',
    });

    expect(depsOf('packages/app/src/index.ts')).toEqual(['packages/core/src/index.ts']);
  });

  it('разрешает подпуть пакета', () => {
    const { depsOf } = build({
      'packages/core/package.json': JSON.stringify({ name: '@acme/core' }),
      'packages/app/package.json': JSON.stringify({ name: '@acme/app' }),
      'packages/app/main.ts': `import { util } from '@acme/core/utils';`,
      'packages/core/utils.ts': 'export const util = 1;',
    });

    expect(depsOf('packages/app/main.ts')).toEqual(['packages/core/utils.ts']);
  });

  it('не делает пакет внешним, если манифест его объявляет', () => {
    const { graph, being } = build({
      'packages/core/package.json': JSON.stringify({ name: '@acme/core', main: 'index.ts' }),
      'packages/core/index.ts': 'export const x = 1;',
      'packages/app/main.ts': [
        `import { x } from '@acme/core';`,
        `import OpenAI from 'openai';`,
      ].join('\n'),
    });

    const main = being.files.find((file) => file.relPath === 'packages/app/main.ts')!;
    // Чужой модуль остался внешним, свой — нет.
    expect(graph.externals.get(main.id)).toEqual(['openai']);
  });

  it('ищет в src, когда main указывает на ещё не собранный файл', () => {
    const { depsOf } = build({
      'packages/core/package.json': JSON.stringify({ name: '@acme/core', main: 'dist/index.js' }),
      'packages/core/src/index.ts': 'export const x = 1;',
      'packages/app/main.ts': `import { x } from '@acme/core';`,
    });

    expect(depsOf('packages/app/main.ts')).toEqual(['packages/core/src/index.ts']);
  });
});

describe('extractImports', () => {
  const node = (relPath: string, ext: string): FileNode => ({
    id: 'x',
    relPath,
    absPath: relPath,
    name: relPath,
    ext,
    sizeBytes: 0,
    isBinary: false,
  });

  it('не падает на файле неизвестного типа, а возвращает пусто', () => {
    expect(extractImports(node('a.zig', '.zig'), 'const std = @import("std");')).toEqual([]);
  });

  it('не считает импортом текст внутри строки', () => {
    const found = extractImports(node('a.ts', '.ts'), `const s = "import x from './fake'";`);
    expect(found).toEqual([]);
  });
});
