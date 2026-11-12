import type { FileSource, LoadedSource, ScannedProject, SourceFile } from '@cognidoc/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import { FileStore } from '../system/being/fileStore';
import { beingOf, createFsFileSource, preloadReader } from '../system/being/fsFileSource';
import { scanBeing } from '../system/being/fsScanner';
import { buildDependencyGraph } from '../system/graph/importGraph';
import { makeProject } from './fixture';

/**
 * Порт файлов проверяется по двум обещаниям среза: реализация над диском
 * даёт ровно то же, что прежние сканер и хранилище, а ядро работает над
 * источником, у которого диска нет вовсе.
 */

let cleanup: (() => void) | null = null;

afterEach(() => {
  cleanup?.();
  cleanup = null;
});

const LIMITS = { maxFileChars: 24_000, chunkChars: 12_000, hardFileCharLimit: 400_000 };

function file(relPath: string, isBinary = false): SourceFile {
  return {
    id: relPath,
    relPath,
    absPath: `/virtual/${relPath}`,
    name: relPath.split('/').pop() ?? relPath,
    ext: relPath.slice(relPath.lastIndexOf('.')),
    sizeBytes: 10,
    isBinary,
  };
}

/** Источник в памяти: никакой файловой системы, только словарь путь → текст. */
function memorySource(contents: Record<string, string>, binary: string[] = []) {
  const files = [
    ...Object.keys(contents).map((path) => file(path)),
    ...binary.map((path) => file(path, true)),
  ];
  const loads: string[] = [];
  const store = new FileStore(LIMITS.maxFileChars, LIMITS.chunkChars);

  const source: FileSource = {
    async scan(): Promise<ScannedProject> {
      return {
        rootDir: '/virtual',
        files,
        tree: files.map((f) => f.relPath).join('\n'),
        skipped: [],
      };
    },
    async load(node: SourceFile): Promise<LoadedSource | null> {
      loads.push(node.relPath);
      const content = contents[node.relPath];
      if (content === undefined) return null;

      return {
        node,
        content,
        lineCount: content.split('\n').length,
        contentHash: `hash-${node.relPath}`,
        truncated: false,
      };
    },
    chunk: (loaded) => store.chunk(loaded),
  };

  return { source, loads };
}

describe('FileSource над диском', () => {
  it('даёт то же Бытие, что прежний сканер', async () => {
    const project = makeProject({ 'src/a.ts': 'export const a = 1;', 'logo.png': 'x' });
    cleanup = project.cleanup;

    const source = createFsFileSource(LIMITS.maxFileChars, LIMITS.chunkChars);
    const viaPort = beingOf(await source.scan(project.rootDir, LIMITS));
    const direct = scanBeing(project.rootDir, LIMITS);

    expect(viaPort).toEqual(direct);
  });

  it('читает содержимое так же, как FileStore', async () => {
    const project = makeProject({ 'src/a.ts': 'line one\nline two' });
    cleanup = project.cleanup;

    const source = createFsFileSource(LIMITS.maxFileChars, LIMITS.chunkChars);
    const being = beingOf(await source.scan(project.rootDir, LIMITS));
    const node = being.files[0]!;

    expect(await source.load(node)).toEqual(
      new FileStore(LIMITS.maxFileChars, LIMITS.chunkChars).load(node),
    );
  });

  it('граф через предзагрузку совпадает с графом через FileStore', async () => {
    const project = makeProject({
      'src/main.ts': "import { lib } from './lib';\nexport const main = lib;",
      'src/lib.ts': 'export const lib = 1;',
    });
    cleanup = project.cleanup;

    const source = createFsFileSource(LIMITS.maxFileChars, LIMITS.chunkChars);
    const being = beingOf(await source.scan(project.rootDir, LIMITS));
    const viaPort = buildDependencyGraph(being, await preloadReader(source, being));
    const direct = buildDependencyGraph(
      being,
      new FileStore(LIMITS.maxFileChars, LIMITS.chunkChars),
    );

    expect(viaPort.graph.edges).toEqual(direct.graph.edges);
    expect(viaPort.stats).toEqual(direct.stats);
  });
});

describe('FileSource без диска', () => {
  it('строит граф по источнику в памяти', async () => {
    const { source } = memorySource({
      'src/main.ts': "import { lib } from './lib';",
      'src/lib.ts': 'export const lib = 1;',
    });

    const being = beingOf(await source.scan('/virtual', LIMITS));
    const { graph } = buildDependencyGraph(being, await preloadReader(source, being));

    expect(graph.dependencies.get('src/main.ts')).toEqual(new Set(['src/lib.ts']));
  });

  it('читает каждый текстовый файл один раз и не трогает бинарные', async () => {
    const { source, loads } = memorySource({ 'a.ts': 'a', 'b.ts': 'b' }, ['logo.png']);

    const being = beingOf(await source.scan('/virtual', LIMITS));
    const reader = await preloadReader(source, being);
    reader.load(being.files[0]!);
    reader.load(being.files[0]!);

    expect(loads.sort()).toEqual(['a.ts', 'b.ts']);
    expect(reader.load(being.files.find((f) => f.isBinary)!)).toBeNull();
  });

  it('отдаёт null, если источник не смог прочитать файл', async () => {
    const { source } = memorySource({});
    const ghost = file('ghost.ts');
    const reader = await preloadReader(source, {
      rootDir: '/virtual',
      files: [ghost],
      tree: '',
      skipped: [],
    });

    expect(reader.load(ghost)).toBeNull();
  });

  it('режет крупный файл правилами источника', async () => {
    const big = Array.from({ length: 4_000 }, (_, i) => `export const v${i} = ${i};`).join('\n');
    const { source } = memorySource({ 'big.ts': big });

    const being = beingOf(await source.scan('/virtual', LIMITS));
    const reader = await preloadReader(source, being);
    const loaded = reader.load(being.files[0]!)!;

    expect(reader.chunk(loaded).length).toBeGreaterThan(1);
  });
});
