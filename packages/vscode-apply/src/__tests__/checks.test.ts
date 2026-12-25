import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { generator } from '../checks';

describe('выбор генератора в папке галактики', () => {
  let root: string;
  const publication = { etag: null, graph: true, mode: 'fast' as const, complete: true };
  function install(name: string) {
    const path = join(root, 'node_modules', name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, '');
    return path;
  }
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'cognidoc-cli-'));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('использует автономный пакет и сохраняет узловой режим', () => {
    const entry = install('cognidoc/bin/gen.cjs');
    expect(generator(root, '', publication).args).toEqual([
      entry,
      'generate',
      '--dir',
      '.',
      '--mode',
      'fast',
      '--node-graph',
    ]);
  });

  it('сохраняет приоритет настройки и локального @cognidoc/cli', () => {
    install('cognidoc/bin/gen.cjs');
    const cli = install('@cognidoc/cli/dist/index.js');
    const explicit = install('custom/gen.js');
    expect(generator(root, '', publication).args[0]).toBe(cli);
    expect(generator(root, explicit, publication).args[0]).toBe(explicit);
    expect(() => generator(root, join(root, 'missing.js'), publication)).toThrow('generatorPath');
    expect(() => generator(root, 'relative.js', publication)).toThrow('generatorPath');
  });
});
