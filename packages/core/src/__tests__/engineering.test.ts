import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Component, FileNode, FileRepresentation } from '../types';

vi.mock('../system/io/logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../system/io/logger')>();
  return { ...actual, info: vi.fn(), warn: vi.fn() };
});

vi.mock('../system/orchestration/componentAnalysis', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../system/orchestration/componentAnalysis')>();
  return { ...actual, analyseComponent: vi.fn() };
});

import { analyseComponent } from '../system/orchestration/componentAnalysis';
import { info } from '../system/io/logger';
import { refineWithSearch } from '../system/orchestration/run/engineering';

describe('уточнение через поиск', () => {
  beforeEach(() => {
    vi.mocked(info).mockClear();
    vi.mocked(analyseComponent).mockReset();
  });

  it('показывает прогресс для каждой из 37 компонент', async () => {
    const count = 37;
    const representations = new Map<string, FileRepresentation>();
    const components: Component[] = [];
    const fileById = new Map<string, FileNode>();

    for (let index = 0; index < count; index += 1) {
      const id = `component-${index}`;
      const fileId = `file-${index}`;
      const relPath = `file-${index}.ts`;
      components.push({ id, fileIds: [fileId], isCycle: false } as Component);
      fileById.set(fileId, { id: fileId, relPath, isBinary: false } as FileNode);
      representations.set(id, {
        componentId: id,
        relPaths: [relPath],
        purpose: 'test',
        openQuestions: [{ question: 'что делает компонент?', candidates: [] }],
      } as any);
    }

    vi.mocked(analyseComponent).mockImplementation(async (_author, component) => ({
      ...representations.get(component.id)!,
      openQuestions: [],
    }));

    const search = {
      search: vi.fn(async () => [{ source: 'docs', text: 'контекст' }]),
    };
    const structure = {
      topology: { components },
      graph: { dependencies: new Map(), externals: new Map() },
      fileById,
      componentByFile: new Map(components.flatMap((component) => component.fileIds.map((id) => [id, component]))),
      index: {},
    };
    const run = {
      config: { engineerIterationLimit: 2, concurrency: 4 },
      author: {},
      being: {},
      store: {},
      ports: { search },
    };

    await refineWithSearch(run as never, structure as never, representations);

    expect(search.search).toHaveBeenCalledTimes(count);
    expect(info).toHaveBeenCalledWith('Уточнение 1/37: file-0.ts');
    expect(info).toHaveBeenCalledWith('Уточнение 37/37: file-36.ts');
    expect(info).toHaveBeenCalledWith('Уточнение 37/37: готово — file-36.ts');
  });
});