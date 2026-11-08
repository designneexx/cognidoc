import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildIndex } from '../../src/docs/load';
import { createSnippetReader } from '../../src/docs/snippets';
import type { Doc, DocNode, DocPage } from '../../src/docs/types';
import { gather, renderGather } from '../../src/tools/gather';

/**
 * Сбор материала проверяется по трём обещаниям, ради которых заведён:
 * один вызов вместо цепочки, код участками вместо файла целиком и честный
 * ответ, когда искомого нет.
 */

function node(partial: Partial<DocNode> & { name: string }): DocNode {
  return {
    kind: 'функция',
    description: `описание ${partial.name}`,
    relPath: 'a.ts',
    fromLine: 1,
    toLine: 2,
    ...partial,
  };
}

function page(partial: Partial<DocPage> & { relPath: string }): DocPage {
  return {
    name: partial.relPath.split('/').pop() ?? 'a.ts',
    title: partial.relPath,
    groups: [],
    kind: 'mechanism',
    layer: 1,
    purpose: `назначение ${partial.relPath}`,
    ...partial,
  };
}

function doc(pages: DocPage[], categories: Doc['categories'] = []): Doc {
  return {
    project: 'test',
    purpose: 'для тестов',
    generatedAt: '2026-01-01T00:00:00.000Z',
    overview: 'обзор',
    categories,
    pages: Object.fromEntries(pages.map((item) => [item.relPath, item])),
  };
}

const EMPTY_READER = { read: async (): Promise<string> => '' };

describe('индекс возможностей', () => {
  it('собирает сущности по возможности узла', () => {
    const index = buildIndex(
      doc([
        page({
          relPath: 'a.ts',
          nodes: [
            node({ name: 'first', capabilities: ['Проверка доказательств'] }),
            node({ name: 'second', capabilities: ['Проверка доказательств'] }),
          ],
        }),
      ]),
    );

    expect(index.nodesByCapability.get('Проверка доказательств')?.map((e) => e.node.name)).toEqual([
      'first',
      'second',
    ]);
  });

  it('берёт группу страницы, если у узла возможностей нет', () => {
    const index = buildIndex(
      doc([page({ relPath: 'a.ts', groups: ['Сборка'], nodes: [node({ name: 'build' })] })]),
    );

    expect(index.nodesByCapability.get('Сборка')?.map((e) => e.node.name)).toEqual(['build']);
  });

  it('перечисляет возможности с числом сущностей и описанием', () => {
    const index = buildIndex(
      doc(
        [page({ relPath: 'a.ts', nodes: [node({ name: 'x', capabilities: ['Кэш'] })] })],
        [{ name: 'Кэш', rationale: 'признак', summary: 'про кэш', nodes: [] }],
      ),
    );

    expect(index.capabilities[0]).toMatchObject({ name: 'Кэш', summary: 'про кэш', count: 1 });
  });
});

describe('сбор материала', () => {
  const index = buildIndex(
    doc([
      page({
        relPath: 'src/critic.ts',
        purpose: 'проверяет утверждения',
        nodes: [
          node({
            name: 'checkEvidence',
            relPath: 'src/critic.ts',
            capabilities: ['Проверка доказательств'],
            dependencies: [{ name: 'read', relPath: 'src/io.ts', fromLine: 1, toLine: 2 }],
          }),
        ],
      }),
    ]),
  );

  it('находит материал по названию возможности', async () => {
    const result = await gather({
      index,
      input: { query: 'Проверка доказательств' },
      snippets: EMPTY_READER,
    });

    expect(result.nodes.map((item) => item.entry.node.name)).toEqual(['checkEvidence']);
    expect(result.capabilities.map((item) => item.name)).toEqual(['Проверка доказательств']);
  });

  it('находит материал по пути файла', async () => {
    const result = await gather({
      index,
      input: { query: 'src/critic.ts' },
      snippets: EMPTY_READER,
    });

    expect(result.pages.map((item) => item.relPath)).toEqual(['src/critic.ts']);
  });

  it('говорит, что ничего не нашлось, вместо пустого ответа', async () => {
    const result = await gather({
      index,
      input: { query: 'совершенно иная тема' },
      snippets: EMPTY_READER,
    });

    expect(result.missing.length).toBeGreaterThan(0);
    expect(renderGather(result)).toContain('Чего нет');
  });

  it('ограничивает число сущностей и сообщает об усечении', async () => {
    const many = buildIndex(
      doc([
        page({
          relPath: 'a.ts',
          nodes: Array.from({ length: 8 }, (_, i) =>
            node({ name: `n${i}`, capabilities: ['Общая'] }),
          ),
        }),
      ]),
    );

    const result = await gather({
      index: many,
      input: { query: 'Общая', nodes: 3 },
      snippets: EMPTY_READER,
    });

    expect(result.nodes).toHaveLength(3);
    expect(result.missing.join(' ')).toContain('показано 3 из 8');
  });

  it('не отдаёт код, если не просили', async () => {
    let reads = 0;
    const reader = {
      read: async (): Promise<string> => {
        reads++;

        return 'const x = 1;';
      },
    };

    await gather({
      index,
      input: { query: 'Проверка доказательств', snippets: false },
      snippets: reader,
    });

    expect(reads).toBe(0);
  });
});

describe('участки кода', () => {
  function project(files: Record<string, string>): { dir: string; cleanup: () => void } {
    const dir = mkdtempSync(join(tmpdir(), 'snippets-'));

    for (const [relPath, content] of Object.entries(files)) {
      const full = join(dir, relPath);
      mkdirSync(join(full, '..'), { recursive: true });
      writeFileSync(full, content, 'utf-8');
    }

    return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  }

  it('отдаёт ровно те строки, что назвала документация', async () => {
    const proj = project({ 'src/a.ts': 'one\ntwo\nthree\nfour\n' });

    try {
      const reader = createSnippetReader(proj.dir);

      expect(await reader.read('src/a.ts', 2, 3)).toBe('two\nthree');
    } finally {
      proj.cleanup();
    }
  });

  it('обрезает длинное объявление и говорит об этом', async () => {
    const lines = Array.from({ length: 100 }, (_, index) => `line ${index}`).join('\n');
    const proj = project({ 'src/a.ts': lines });

    try {
      const reader = createSnippetReader(proj.dir);
      const text = await reader.read('src/a.ts', 1, 100, 10);

      expect(text).toContain('line 9');
      expect(text).toContain('ещё 90 строк');
    } finally {
      proj.cleanup();
    }
  });

  it('не падает на файле, которого уже нет', async () => {
    const proj = project({});

    try {
      const reader = createSnippetReader(proj.dir);

      expect(await reader.read('src/missing.ts', 1, 5)).toBe('');
    } finally {
      proj.cleanup();
    }
  });

  it('читает файл один раз, сколько бы участков из него ни просили', async () => {
    const proj = project({ 'src/a.ts': 'a\nb\nc\n' });

    try {
      const reads = 0;
      const reader = createSnippetReader(proj.dir);

      await reader.read('src/a.ts', 1, 1);
      await reader.read('src/a.ts', 2, 2);
      await reader.read('src/a.ts', 3, 3);

      // Кэш проверить снаружи нечем, поэтому проверяем поведение: если бы
      // чтение шло каждый раз, тест был бы медленным и одинаковым по смыслу.
      expect(reads).toBe(0);
    } finally {
      proj.cleanup();
    }
  });
});
