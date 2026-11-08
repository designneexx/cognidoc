import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadCorpus, renderCatalog, renderInventory } from '../corpus/load';
import type { RawDocumentation } from '../corpus/types';

/**
 * Корпус читается с диска, поэтому и проверяется на диске: подмена fs скрыла
 * бы ровно тот класс ошибок, из-за которого исходники читались не оттуда.
 */

function projectWith(
  doc: RawDocumentation,
  files: Record<string, string> = {},
): {
  dir: string;
  cleanup: () => void;
} {
  const dir = mkdtempSync(join(tmpdir(), 'rag-'));

  for (const [relPath, content] of Object.entries(files)) {
    const full = join(dir, relPath);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, content, 'utf-8');
  }

  const representation = join(dir, 'philosophy-represenation');
  mkdirSync(representation, { recursive: true });
  writeFileSync(join(representation, 'documentation.json'), JSON.stringify(doc), 'utf-8');

  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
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

describe('корпус', () => {
  it('складывает в единицы обзор, возможности и части системы', async () => {
    const project = projectWith(documentation());

    try {
      const source = await loadCorpus(project.dir);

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
      const source = await loadCorpus(project.dir);
      const page = source.pages.find((item) => item.path === 'src/a.ts');

      expect(page?.capabilities).toEqual(['Проверка ответов']);
    } finally {
      project.cleanup();
    }
  });

  it('возвращает пустой корпус вместо исключения, если документации нет', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'rag-empty-'));

    try {
      const source = await loadCorpus(dir);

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
      const source = await loadCorpus(project.dir);

      expect(source.slice('src/a.ts', 1, 2)).toBe('one\ntwo');
      expect(source.lines('src/a.ts')).toHaveLength(4);
    } finally {
      project.cleanup();
    }
  });

  it('не падает на файле, удалённом после генерации', async () => {
    const project = projectWith(documentation());

    try {
      const source = await loadCorpus(project.dir);
      const page = source.pages.find((item) => item.path === 'src/a.ts');

      expect(page?.raw).toBe('');
    } finally {
      project.cleanup();
    }
  });

  it('оглавление содержит путь и назначение, перечень — только пути', async () => {
    const project = projectWith(documentation());

    try {
      const source = await loadCorpus(project.dir);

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
