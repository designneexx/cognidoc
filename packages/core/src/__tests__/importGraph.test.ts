import { describe, it, expect, afterEach } from 'vitest';
import { createSyntaxIndex, type SyntaxIndex } from '../syntax/index';
import { FileStore } from '../system/being/fileStore';
import { scanBeing } from '../system/being/fsScanner';
import { extractImportsDetailed } from '../system/graph/adapters';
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

describe('extractImportsDetailed: список импортов', () => {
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
    expect(
      extractImportsDetailed(node('a.zig', '.zig'), 'const std = @import("std");').imports,
    ).toEqual([]);
  });

  it('не считает импортом текст внутри строки', () => {
    const found = extractImportsDetailed(
      node('a.ts', '.ts'),
      `const s = "import x from './fake'";`,
    );
    expect(found.imports).toEqual([]);
  });
});

/**
 * Импорты после миграции на дерево.
 *
 * Проверка идёт через настоящий `buildDependencyGraph` с индексом разбора:
 * ошибка была не в извлечении, а на резолвинге — точка в расширении C++
 * превращалась в разделитель пути, и локальный заголовок уходил во внешние.
 */
function buildWithSyntax(files: Record<string, string>): ReturnType<typeof build> & {
  stats: ReturnType<typeof buildDependencyGraph>['stats'];
} {
  const project = makeProject(files);
  cleanup = project.cleanup;

  const being = scanBeing(project.rootDir, { hardFileCharLimit: 400_000 });
  const store = new FileStore(24_000, 12_000);
  const { graph, stats } = buildDependencyGraph(being, store, createSyntaxIndex());
  const byId = new Map(being.files.map((file) => [file.id, file]));
  const byPath = new Map(being.files.map((file) => [file.relPath, file]));

  return {
    being,
    graph,
    stats,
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

describe('buildDependencyGraph — импорты tree-sitter', () => {
  it('C++: локальный заголовок в кавычках даёт resolved-связь', () => {
    const { depsOf } = buildWithSyntax({
      'src/main.cpp': '#include "core.hpp"\nint main() { return 0; }\n',
      'src/core.hpp': '#pragma once\nint core();\n',
    });

    expect(depsOf('src/main.cpp')).toEqual(['src/core.hpp']);
  });

  it('C++: системный заголовок остаётся внешним', () => {
    const { being, graph } = buildWithSyntax({
      'src/main.cpp': '#include <vector>\nint main() { return 0; }\n',
    });
    const main = being.files.find((file) => file.relPath === 'src/main.cpp')!;
    const edge = graph.edges.find((item) => item.from === main.id);

    expect(edge).toMatchObject({ status: 'external', specifier: 'vector', to: '__external__' });
  });

  it('C++: отсутствующий локальный заголовок — unresolved, а не external', () => {
    const { being, graph } = buildWithSyntax({
      'src/main.cpp': '#include "missing.hpp"\nint main() { return 0; }\n',
    });
    const main = being.files.find((file) => file.relPath === 'src/main.cpp')!;
    const edge = graph.edges.find((item) => item.from === main.id);

    expect(edge).toMatchObject({ status: 'unresolved', specifier: 'missing.hpp' });
  });

  it('C#: using, совпавший с путём, даёт resolved-связь', () => {
    const { depsOf } = buildWithSyntax({
      'src/App/Program.cs': 'using App.Core;\nclass Program {}\n',
      'src/App/Core.cs': 'namespace App.Core;\nclass Core {}\n',
    });

    expect(depsOf('src/App/Program.cs')).toEqual(['src/App/Core.cs']);
  });

  it('C#: системное пространство имён остаётся внешним', () => {
    const { being, graph } = buildWithSyntax({
      'src/Program.cs': 'using System.Linq;\nclass Program {}\n',
    });
    const program = being.files.find((file) => file.relPath === 'src/Program.cs')!;
    const edge = graph.edges.find((item) => item.from === program.id);

    expect(edge).toMatchObject({ status: 'external', specifier: 'System.Linq' });
  });
});

describe('статус разбора не маскируется под файл без импортов', () => {
  const file: FileNode = {
    id: 'a.ts',
    relPath: 'a.ts',
    absPath: 'a.ts',
    name: 'a.ts',
    ext: '.ts',
    sizeBytes: 0,
    isBinary: false,
  };

  function stub(status: 'failed' | 'unsupported' | 'partial'): SyntaxIndex {
    return {
      get: () => ({ relPath: 'a.ts', ext: '.ts', status, decls: [], imports: [], errors: [] }),
      stats: () => ({ parsed: 1, failed: 0, partial: 0, unsupported: 0 }),
    } as unknown as SyntaxIndex;
  }

  it('ошибка разбора остаётся ошибкой, а не пустым списком', () => {
    expect(extractImportsDetailed(file, 'x', stub('failed'))).toMatchObject({
      imports: [],
      status: 'failed',
    });
  });

  it('неподдержанный разбор не подменяется регулярным путём', () => {
    // Прежде `unsupported` уходил в legacy-адаптер и возвращался как `ok`:
    // «грамматика не загрузилась» выглядело успешно разобранным файлом.
    expect(extractImportsDetailed(file, 'x', stub('unsupported'))).toMatchObject({
      imports: [],
      status: 'unsupported',
    });
  });

  it('файл без импортов разобран успешно — это другой статус', () => {
    expect(extractImportsDetailed(file, 'const a = 1;', createSyntaxIndex())).toMatchObject({
      imports: [],
      status: 'ok',
    });
  });

  it('неподдержанные файлы считаются отдельно в статистике графа', () => {
    const project = makeProject({ 'a.ts': 'const a = 1;' });
    cleanup = project.cleanup;

    const being = scanBeing(project.rootDir, { hardFileCharLimit: 400_000 });
    const store = new FileStore(24_000, 12_000);
    const { graph, stats } = buildDependencyGraph(being, store, stub('unsupported'));

    expect(stats.parseUnsupported).toBeGreaterThan(0);
    expect(stats.parseFailed).toBe(0);
    expect(graph.edges).toEqual([]);
  });
});
