import type { AtomicNode, NodeGraph } from '@cognidoc/contracts';
import { describe, expect, it } from 'vitest';
import { dependencyVolumes, ownCodeLines, volumeRatio } from '../components/graphVolume';
import { fileCodeLines, projectTree } from '../components/projectGraphModel';
import type { DocNode, DocPage, Documentation } from '../docs/doc';

describe('объём кода в 3D', () => {
  it('не обходит потребителей, завершает цикл, пропускает дубли, петли и отсутствующие цели', () => {
    const nodes = [
      { id: 'a', lines: 3, dependencies: ['b', 'd', 'b', 'a'] },
      { id: 'b', lines: 1, estimated: true, dependencies: ['c', 'missing'] },
      { id: 'c', lines: 2, dependencies: ['b', 'd'] },
      { id: 'd', lines: 2, dependencies: [] },
      { id: 'caller', lines: 500, dependencies: ['a'] },
    ];
    expect(Object.fromEntries(dependencyVolumes(nodes))).toEqual({
      a: { lines: 8, estimated: true },
      b: { lines: 5, estimated: true },
      c: { lines: 5, estimated: true },
      d: { lines: 2, estimated: false },
      caller: { lines: 508, estimated: true },
    });
    expect(dependencyVolumes(nodes.slice().reverse())).toEqual(dependencyVolumes(nodes));
    expect(dependencyVolumes([]).size).toBe(0);
    expect(volumeRatio(0, 0)).toEqual(0);
  });
  it('сохраняет нулевой размер тела и оценивает старые снимки по диапазонам', () => {
    const fn = { kind: 'функция', fromLine: 5, toLine: 9, relPath: 'file.ts' };
    expect(ownCodeLines(fn)).toBe(3);
    expect(ownCodeLines({ ...fn, relPath: 'file.py' })).toBe(4);
    expect(ownCodeLines({ ...fn, codeLines: 0 })).toBe(0);
    expect(ownCodeLines({ ...fn, toLine: 5 })).toBe(1);
  });
  it('учитывает скрытых соседей в других пакетах. Папки, файлы и объявления считаются отдельно', () => {
    const node = (
      id: string,
      relPath: string,
      codeLines: number,
      kind = 'функция',
    ): AtomicNode => ({
      id,
      name: id,
      kind,
      projectId: 'p',
      relPath,
      fromLine: 1,
      toLine: 50,
      codeLines,
      hash: id,
      incomplete: false,
      declaration: id,
    });
    const graph: NodeGraph = {
      projectId: 'p',
      version: 1,
      documentation: [],
      hypotheses: [],
      limitations: [],
      nodes: [
        ...['app', 'lib', 'base', 'caller'].flatMap((pkg) => [
          node(pkg, pkg + '/package.json', 1, 'файл'),
          node(pkg + '.js', pkg + '/index.js', 10, 'файл'),
        ]),
        node('source', 'app/index.js', 3),
        node('other', 'base/index.js', 1),
        node('child', 'lib/index.js', 2),
        node('deep', 'base/index.js', 2),
        node('callerFn', 'caller/index.js', 100),
        node('sibling', 'app/index.js', 4),
      ],
      explicit: [
        ...['source other', 'source child', 'child other', 'child deep', 'callerFn source'].map(
          (edge) => {
            const [from, to] = edge.split(' ');
            return {
              from: from!,
              to,
              kind: 'calls' as const,
              line: 1,
              status: 'resolved' as const,
              reference: to!,
            };
          },
        ),
        {
          from: 'source',
          to: 'sibling',
          reference: 'sibling',
          status: 'resolved',
          kind: 'contains',
          line: 1,
        },
        {
          from: 'source',
          to: 'callerFn',
          reference: 'x',
          status: 'ambiguous',
          kind: 'uses',
          line: 1,
        },
      ],
    };
    const doc = { nodeGraph: graph, pages: {}, project: 'p' } as Documentation & {
      nodeGraph: NodeGraph;
    };
    const tree = projectTree(doc);
    const totals = Object.fromEntries(tree.entries.map((n) => [n.id, n.lines]));
    expect(totals).toMatchObject({
      'entity:source': 8,
      'entity:child': 5,
      'entity:deep': 2,
      'entity:other': 1,
      'file:app/index.js': 30,
      'file:lib/index.js': 20,
      'file:base/index.js': 10,
      'package:app': 31,
      'package:lib': 21,
      'package:base': 11,
    });
    expect(tree.root.lines).toBe(44);
    expect(fileCodeLines(doc).get('app/index.js')).toBe(10);
    expect(fileCodeLines(doc)).toBe(fileCodeLines(doc));
    expect(
      fileCodeLines({
        ...doc,
        nodeGraph: undefined,
        pages: {
          'p.ts': {
            relPath: 'p.ts',
            nodes: [{ toLine: 20 }, { toLine: 12 }] as DocNode[],
          } as DocPage,
        },
      }).get('p.ts'),
    ).toBe(20);
  });
});
