import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { corpusOf, renderCatalog, renderInventory } from '../corpus/load';
import type { RawDocumentation } from '../corpus/types';
import { buildCorpusMap } from '../retrieve/map';

/**
 * Исходники читаются с диска, поэтому и проверяются на диске: подмена fs скрыла
 * бы ровно тот класс ошибок, из-за которого исходники читались не оттуда.
 * Документация приходит из базы — в тестах это готовый объект.
 */

function projectWith(
  doc: RawDocumentation,
  files: Record<string, string> = {},
): {
  dir: string;
  doc: RawDocumentation;
  cleanup: () => void;
} {
  const dir = mkdtempSync(join(tmpdir(), 'rag-'));

  for (const [relPath, content] of Object.entries(files)) {
    const full = join(dir, relPath);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, content, 'utf-8');
  }

  // Документация приходит из базы готовым объектом; на диске — только исходники.
  return { dir, doc, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function documentation(): RawDocumentation {
  return {
    project: 'Проба',
    purpose: 'проверка корпуса',
    overview: 'обзор проекта',
    categories: [
      {
        name: 'Проверка ответов',
        rationale: 'единый признак',
        summary: 'сводка возможности',
        keyPoints: ['правило'],
        parts: ['src/a.ts'],
        coveredParts: ['src/a.ts'],
        nodes: [{ name: 'check', relPath: 'src/a.ts', fromLine: 1, toLine: 3 }],
      },
    ],
    pages: {
      'src/a.ts': {
        relPath: 'src/a.ts',
        title: 'Проверка',
        groups: ['Проверка ответов'],
        purpose: 'проверяет утверждения',
        usedBy: [],
        externals: [],
        claims: [],
        connections: [],
        nodes: [
          {
            name: 'check',
            kind: 'функция',
            description: 'проверяет',
            relPath: 'src/a.ts',
            fromLine: 1,
            toLine: 3,
            tags: ['валидация'],
            capabilities: ['Проверка ответов'],
            dependencies: [
              {
                name: 'open',
                relPath: 'src/b.ts',
                fromLine: 1,
                toLine: 2,
                usages: [{ relPath: 'src/a.ts', line: 2, text: 'open()' }],
              },
            ],
            dependents: [],
          },
        ],
      },
      'src/b.ts': {
        relPath: 'src/b.ts',
        title: 'Чтение',
        groups: ['Чтение файлов'],
        purpose: 'читает файлы',
        nodes: [],
        claims: [],
        connections: [],
        externals: [],
        usedBy: [],
      },
    },
  };
}

function withTestPage(doc: RawDocumentation): RawDocumentation {
  return {
    ...doc,
    pages: {
      ...doc.pages,
      'src/a.test.ts': {
        relPath: 'src/a.test.ts',
        title: 'Тесты проверки',
        purpose: 'проверяет утверждения из src/a.ts',
        dependsOn: [{ relPath: 'src/a.ts', purpose: 'проверяет' }],
        usedBy: [],
        externals: [],
        claims: [],
        connections: [],
        nodes: [],
      },
    },
  };
}

describe('корпус', () => {
  it('складывает в единицы обзор, возможности и части системы', async () => {
    const project = projectWith(documentation());

    try {
      const source = corpusOf(project.doc, project.dir);

      expect(source.pages.map((page) => page.kind)).toEqual([
        'overview',
        'category',
        'page',
        'page',
      ]);
      expect(source.pages[1]?.path).toBe('возможность: Проверка ответов');
    } finally {
      project.cleanup();
    }
  });

  it('берёт возможности узла, даже если их нет среди категорий части', async () => {
    const project = projectWith(documentation());

    try {
      const source = corpusOf(project.doc, project.dir);
      const page = source.pages.find((item) => item.path === 'src/a.ts');

      expect(page?.capabilities).toEqual(['Проверка ответов']);
    } finally {
      project.cleanup();
    }
  });

  it('возвращает пустой корпус вместо исключения, если документации нет', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'rag-empty-'));

    try {
      const source = corpusOf(undefined, dir);

      expect(source.pages).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('читает строки файла один раз на путь', async () => {
    const project = projectWith(documentation(), {
      'src/a.ts': 'one\ntwo\nthree\n',
    });

    try {
      const source = corpusOf(project.doc, project.dir);

      expect(source.slice('src/a.ts', 1, 2)).toBe('one\ntwo');
      expect(source.lines('src/a.ts')).toHaveLength(4);
    } finally {
      project.cleanup();
    }
  });

  it('не падает на файле, удалённом после генерации, и помечает его missing', async () => {
    const project = projectWith(documentation());

    try {
      const source = corpusOf(project.doc, project.dir);
      const page = source.pages.find((item) => item.path === 'src/a.ts');

      expect(page?.raw).toBe('');
      expect(page?.rawState).toBe('missing');
    } finally {
      project.cleanup();
    }
  });

  it('отличает пустой исходник от удалённого', async () => {
    const project = projectWith(documentation(), { 'src/a.ts': '' });

    try {
      const source = corpusOf(project.doc, project.dir);

      expect(source.pages.find((item) => item.path === 'src/a.ts')?.rawState).toBe('empty');
      expect(source.pages.find((item) => item.path === 'src/b.ts')?.rawState).toBe('missing');
    } finally {
      project.cleanup();
    }
  });

  it('помечает прочитанный исходник как ok', async () => {
    const project = projectWith(documentation(), { 'src/a.ts': 'const a = 1;' });

    try {
      const source = corpusOf(project.doc, project.dir);
      const page = source.pages.find((item) => item.path === 'src/a.ts');

      expect(page?.rawState).toBe('ok');
      expect(page?.raw).toBe('const a = 1;');
    } finally {
      project.cleanup();
    }
  });

  it('не выбрасывает тестовую страницу как шум и сохраняет её связи', async () => {
    const project = projectWith(withTestPage(documentation()));

    try {
      const source = corpusOf(project.doc, project.dir);
      const page = source.pages.find((item) => item.path === 'src/a.test.ts');

      expect(page).toBeTruthy();
      expect(page?.dependsOn).toEqual(['src/a.ts']);
    } finally {
      project.cleanup();
    }
  });

  it('связывает тест с проверяемым файлом в обе стороны', async () => {
    const project = projectWith(withTestPage(documentation()));

    try {
      const source = corpusOf(project.doc, project.dir);
      const map = buildCorpusMap(source.pages);

      expect(map.linksOf('src/a.test.ts')).toContainEqual(
        expect.objectContaining({ path: 'src/a.ts', kind: 'direct' }),
      );
      expect(map.linksOf('src/a.ts')).toContainEqual(
        expect.objectContaining({ path: 'src/a.test.ts', kind: 'direct' }),
      );
    } finally {
      project.cleanup();
    }
  });

  it('по-прежнему отсеивает lock-файлы', async () => {
    const doc = documentation();
    const withLock: RawDocumentation = {
      ...doc,
      pages: {
        ...doc.pages,
        'package-lock.json': { relPath: 'package-lock.json', title: 'lock', nodes: [] },
      },
    };
    const project = projectWith(withLock);

    try {
      const source = corpusOf(project.doc, project.dir);

      expect(source.pages.some((item) => item.path === 'package-lock.json')).toBe(false);
    } finally {
      project.cleanup();
    }
  });

  it('оглавление содержит путь и назначение, перечень — только пути', async () => {
    const project = projectWith(documentation());

    try {
      const source = corpusOf(project.doc, project.dir);

      expect(renderCatalog(source.pages)).toContain('src/a.ts');
      expect(renderCatalog(source.pages)).toContain('проверяет утверждения');
      expect(renderInventory(source.pages)).toBe(
        ['- Обзор проекта', '- возможность: Проверка ответов', '- src/a.ts', '- src/b.ts'].join(
          '\n',
        ),
      );
    } finally {
      project.cleanup();
    }
  });
});
