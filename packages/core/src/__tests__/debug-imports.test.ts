import { describe, expect, it, afterEach } from 'vitest';
import { createSyntaxIndex } from '../syntax/index';
import { FileStore } from '../system/being/fileStore';
import { scanBeing } from '../system/being/fsScanner';
import { buildDependencyGraph } from '../system/graph/importGraph';
import type { Being } from '../types';
import { makeProject } from './fixture';

/**
 * Смешанный проект: связи строятся по дереву для всех языков сразу.
 *
 * Отдельно от узких случаев графа: здесь проверяется, что переход на
 * tree-sitter не «съедает» связи одного языка, пока настраивается другой.
 * Регресс, ради которого тест написан: C++ `#include "core.hpp"` уходил
 * во внешние, потому что точка в расширении превращалась в разделитель пути.
 */

let cleanup: (() => void) | null = null;

afterEach(() => {
  cleanup?.();
  cleanup = null;
});

function graphOf(files: Record<string, string>): {
  being: Being;
  edges: ReturnType<typeof buildDependencyGraph>['graph']['edges'];
  pathOf: (id: string) => string;
  depsOf: (relPath: string) => string[];
} {
  const project = makeProject(files);
  cleanup = project.cleanup;

  const being = scanBeing(project.rootDir, { hardFileCharLimit: 400_000 });
  const store = new FileStore(24_000, 12_000);
  const { graph } = buildDependencyGraph(being, store, createSyntaxIndex());
  const byId = new Map(being.files.map((file) => [file.id, file]));
  const byPath = new Map(being.files.map((file) => [file.relPath, file]));

  return {
    being,
    edges: graph.edges,
    pathOf: (id) => byId.get(id)?.relPath ?? id,
    depsOf: (relPath) => {
      const node = byPath.get(relPath);
      if (!node) throw new Error(`нет файла ${relPath}`);

      return [...(graph.dependencies.get(node.id) ?? [])]
        .map((id) => byId.get(id)?.relPath ?? id)
        .sort();
    },
  };
}

describe('связи в смешанном проекте', () => {
  it('C++, C# и TypeScript дают рёбра в одном прогоне', () => {
    const { depsOf, edges, pathOf, being } = graphOf({
      'src/main.cpp': '#include "core.hpp"\n#include <vector>\nint main() { return 0; }\n',
      'src/core.hpp': '#pragma once\nint core();\n',
      'src/App/Program.cs': 'using App.Core;\nclass Program {}\n',
      'src/App/Core.cs': 'namespace App.Core;\nclass Core {}\n',
      'src/main.ts': "import { a } from './lib';\na();\n",
      'src/lib.ts': 'export const a = 1;\n',
    });

    expect(depsOf('src/main.cpp')).toEqual(['src/core.hpp']);
    expect(depsOf('src/App/Program.cs')).toEqual(['src/App/Core.cs']);
    expect(depsOf('src/main.ts')).toEqual(['src/lib.ts']);

    const external = edges.find((edge) => edge.specifier === 'vector');
    expect(external?.status).toBe('external');

    // Ни одна связь не потерялась в «внешние» по пути.
    expect(
      edges
        .filter((edge) => edge.status === 'external')
        .map((edge) => `${pathOf(edge.from)}:${edge.specifier}`),
    ).toEqual(['src/main.cpp:vector']);

    expect(being.files.length).toBeGreaterThanOrEqual(6);
  });
});
