import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { corpusOf } from '../corpus/load';
import { resolveSourceRoot } from '../corpus/root';
import type { RawDocumentation } from '../corpus/types';

/**
 * Выбор корня проверяется на двух каталогах, которые по-настоящему похожи:
 * оба имеют `package.json`, различаются только вложенными путями. Именно на
 * таком сходстве прежний код и ошибался — принимал свой репозиторий за чужой.
 */

function makeDir(files: Record<string, string>): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'rag-root-'));

  for (const [relPath, content] of Object.entries(files)) {
    const full = join(dir, relPath);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, content, 'utf-8');
  }

  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function doc(rootDir: string | undefined, pages: string[]): RawDocumentation {
  return {
    ...(rootDir ? { rootDir } : {}),
    project: 'Проба',
    pages: Object.fromEntries(pages.map((relPath) => [relPath, { relPath, nodes: [] }])),
  };
}

const PAGES = ['src/index.ts', 'src/bench.ts', 'types.ts'];

describe('корень исходников', () => {
  it('берёт записанный в документации, если явный каталог не подходит', () => {
    const foreign = makeDir({ 'package.json': '{}' });
    const own = makeDir({ 'package.json': '{}', 'src/index.ts': 'export {}', 'src/bench.ts': '' });

    try {
      const chosen = resolveSourceRoot(foreign.dir, doc(own.dir, PAGES));

      expect(chosen).toEqual({ root: own.dir, origin: 'documentation' });
    } finally {
      foreign.cleanup();
      own.cleanup();
    }
  });

  it('явный каталог главнее записанного, когда пути в нём есть', () => {
    const first = makeDir({ 'src/index.ts': '', 'src/bench.ts': '', 'types.ts': '' });
    const second = makeDir({ 'src/index.ts': '', 'src/bench.ts': '', 'types.ts': '' });

    try {
      const chosen = resolveSourceRoot(first.dir, doc(second.dir, PAGES));

      expect(chosen).toEqual({ root: first.dir, origin: 'explicit' });
    } finally {
      first.cleanup();
      second.cleanup();
    }
  });

  it('не обманывается общим package.json: нужен он и глубокие пути', () => {
    const foreign = makeDir({ 'package.json': '{}' });
    const own = makeDir({ 'package.json': '{}', 'src/index.ts': '', 'src/bench.ts': '' });

    try {
      const chosen = resolveSourceRoot(foreign.dir, doc(own.dir, ['package.json', ...PAGES]));

      expect(chosen.origin).toBe('documentation');
    } finally {
      foreign.cleanup();
      own.cleanup();
    }
  });

  it('честно говорит, что корня нет, вместо подмены', () => {
    const foreign = makeDir({ 'package.json': '{}' });

    try {
      const chosen = resolveSourceRoot(foreign.dir, doc(undefined, PAGES));

      expect(chosen).toEqual({ root: foreign.dir, origin: 'none' });
    } finally {
      foreign.cleanup();
    }
  });

  it('без документации оставляет явный каталог', () => {
    const dir = makeDir({});

    try {
      expect(resolveSourceRoot(dir.dir, undefined).origin).toBe('explicit');
    } finally {
      dir.cleanup();
    }
  });
});

describe('корпус и записанный корень', () => {
  it('читает исходник по корню из документации', () => {
    const foreign = makeDir({ 'package.json': '{}' });
    const own = makeDir({
      'src/index.ts': "export { Bench } from './bench'",
      'src/bench.ts': 'export class Bench {}',
      'types.ts': '',
    });

    try {
      const source = corpusOf(doc(own.dir, PAGES), foreign.dir);
      const page = source.pages.find((item) => item.path === 'src/index.ts');

      expect(page?.rawState).toBe('ok');
      expect(page?.raw).toContain("export { Bench } from './bench'");
    } finally {
      foreign.cleanup();
      own.cleanup();
    }
  });
});
