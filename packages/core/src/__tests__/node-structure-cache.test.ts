import type { FileSource } from '@cognidoc/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../config';
import * as grammars from '../syntax/grammars';
import * as parser from '../syntax/parse';
import { buildDependencyGraph } from '../system/graph/importGraph';
import { createInMemoryCache } from '../system/io/fsCache';
import { createInMemoryOutputSink } from '../system/io/fsOutputSink';
import { createInMemoryStorage } from '../system/io/fsStorage';
import { buildNodeStructure } from '../system/nodeGraph/structure';
import { openRun } from '../system/orchestration/run/context';

function fixture() {
  const content: Record<string, string> = {
    'run.ts': "import { run } from './target'; export const start = run();",
    'target.ts': 'export function run(){ return 42; }',
    'src/.token-optimizer/wiki/graph.jsonl': 'unrelated',
  };
  const source: FileSource = {
    async scan(rootDir) {
      return {
        rootDir,
        tree: Object.keys(content).join('\n'),
        skipped: [],
        files: Object.entries(content).map(([relPath, text]) => ({
          relPath,
          id: relPath,
          absPath: rootDir + '/' + relPath,
          name: relPath,
          ext: '.ts',
          sizeBytes: text.length,
          isBinary: false,
        })),
      };
    },
    async load(node) {
      return {
        node,
        content: content[node.relPath]!,
        lineCount: 1,
        contentHash: 'provider-placeholder',
        truncated: false,
      };
    },
    chunk() {
      return [];
    },
  };
  const storage = createInMemoryStorage();
  const ports = {
    storage,
    files: source,
    cache: createInMemoryCache(),
    output: createInMemoryOutputSink(),
  };
  async function build(useCache = true) {
    const run = await openRun(
      'memory://app',
      loadConfig({ nodeGraph: true, dryRun: true, useCache }),
      ports,
    );
    expect(run.being.tree).not.toContain('.token-optimizer');
    const graph = buildDependencyGraph(run.being, run.store, run.syntax);
    return buildNodeStructure(run, graph, 'app');
  }
  return { content, build, storage };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('повторный узловой разбор из снимков', () => {
  it('переиспользует AST-факты, пересвязывает исходный вызов после изменения экспорта и замечает версию грамматики', async () => {
    const { content, build, storage } = fixture();
    const parse = vi.spyOn(parser, 'parseContent');
    const initial = await build();
    expect(initial.explicit).toContainEqual(
      expect.objectContaining({ kind: 'calls', status: 'resolved', reference: 'run' }),
    );
    expect(storage.snapshots.size).toBe(2);
    parse.mockClear();
    const second = await build();
    expect(second).toEqual(initial);
    expect(parse).not.toHaveBeenCalled();
    content['target.ts'] = 'function run(){ return 42; }';
    const changed = await build();
    expect(parse).toHaveBeenCalledOnce();
    expect(parse.mock.calls[0]![0].relPath).toBe('target.ts');
    expect(changed.explicit).toContainEqual(
      expect.objectContaining({ kind: 'calls', status: 'unresolved', reference: 'run' }),
    );
    parse.mockClear();
    vi.spyOn(grammars, 'grammarVersion').mockResolvedValue('another-version');
    await build();
    expect(parse).toHaveBeenCalledTimes(2);
  });

  it('обходит хранилище при --no-cache и разбирает заново после отказа хранилища', async () => {
    const { build, storage } = fixture();
    const read = vi.spyOn(storage, 'get');
    const save = vi.spyOn(storage, 'save');
    const first = await build(false);
    expect(read).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
    read.mockRejectedValue(new Error('unavailable'));
    save.mockRejectedValue(new Error('unavailable'));
    expect(await build()).toEqual(first);
  });
});
