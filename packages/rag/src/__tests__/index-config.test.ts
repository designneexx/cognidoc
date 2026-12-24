import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { corpusOf } from '../corpus/load';
import type { RawDocumentation } from '../corpus/types';
import { loadIndexStoreConfig, projectIdOf, tableFor } from '../index-store/config';
import { toIndexedDocuments } from '../index-store/documents';

/**
 * Фильтрация шума и конфигурация проверяются вместе с преобразованием в
 * документы: важно не то, что `toPages` отсеивает сам, а то, что в индекс не
 * попадает отсеянное — иначе резервная копия файла снова стала бы самым
 * крупным «документом» проекта.
 */

function projectWith(doc: RawDocumentation, files: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'rag-index-'));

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
    generatedAt: '2026-11-12T05:32:16.794Z',
    purpose: 'проверка',
    overview: 'обзор',
    categories: [],
    pages: {
      'src/live.ts': {
        relPath: 'src/live.ts',
        title: 'Живой',
        groups: [],
        kind: 'mechanism',
        layer: 1,
        purpose: 'работает',
        nodes: [],
      },
      'src/conductor.ts.bak': {
        relPath: 'src/conductor.ts.bak',
        title: 'Резервная копия',
        groups: [],
        kind: 'mechanism',
        layer: 1,
        purpose: 'старая версия',
        nodes: [],
      },
      'package-lock.json': {
        relPath: 'package-lock.json',
        title: 'Лок',
        groups: [],
        kind: 'mechanism',
        layer: 1,
        purpose: 'зависимости',
        nodes: [],
      },
      'src/__tests__/a.test.ts': {
        relPath: 'src/__tests__/a.test.ts',
        title: 'Тест',
        groups: [],
        kind: 'mechanism',
        layer: 1,
        purpose: 'проверяет',
        nodes: [],
      },
    },
  };
}

describe('шум в индексе', () => {
  it('не индексирует артефакты, но тесты оставляет', async () => {
    const project = projectWith(documentation());

    try {
      const corpus = corpusOf(project.doc, project.dir);
      const documents = toIndexedDocuments('proj', corpus.pages);
      const paths = documents.map((document) => document.metadata.path);

      expect(paths).toContain('src/live.ts');
      expect(paths).toContain('src/__tests__/a.test.ts');
      expect(paths).not.toContain('src/conductor.ts.bak');
      expect(paths).not.toContain('package-lock.json');
    } finally {
      project.cleanup();
    }
  });
});

describe('конфигурация индекса', () => {
  it('без COGNIDOC_DATABASE_URL индекса нет', () => {
    expect(loadIndexStoreConfig('.', {})).toBeUndefined();
  });

  it('игнорирует модель, размерность, ключ и адрес API из окружения', () => {
    const config = loadIndexStoreConfig('.', {
      COGNIDOC_DATABASE_URL: 'postgres://localhost/db',
      OPEN_AI_API_KEY: 'key',
      COGNIDOC_EMBED_MODEL: 'text-embedding-3-large',
      COGNIDOC_EMBED_DIMENSIONS: '3072',
      OPEN_AI_BASE_URL: 'https://proxy.example/v1',
    });

    expect(config?.searchMode).toBe('lexical');
    expect(config?.embedding).toEqual({ model: 'cognidoc-lexical-v1', dimensions: 0 });
  });

  it('без настроек модели создаёт лексический индекс', () => {
    const config = loadIndexStoreConfig('.', { COGNIDOC_DATABASE_URL: 'postgres://localhost/db' });
    expect(config?.searchMode).toBe('lexical');
    expect(config?.embedding.provider).toBeUndefined();
  });

  it('в явном режиме semantic требует провайдер до запуска индекса', () => {
    expect(() =>
      loadIndexStoreConfig(
        '.',
        { COGNIDOC_DATABASE_URL: 'postgres://localhost/db', OPENAI_API_KEY: 'unused' },
        { database: { searchMode: 'semantic' } },
      ),
    ).toThrow('rag.embedding');
  });

  it('идентификатор проекта по умолчанию стабилен и различается по путям', () => {
    const a = projectIdOf('C:\\Work\\Project');
    const b = projectIdOf('C:\\Work\\Project\\');
    const c = projectIdOf('C:\\Work\\Other');

    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });

  it('явный COGNIDOC_PROJECT_ID важнее вычисленного', () => {
    expect(projectIdOf('.', 'my-project')).toBe('my-project');
  });

  it('размерность зашита в имя таблицы: новая модель не дописывает в старую', () => {
    expect(tableFor(1536)).not.toBe(tableFor(3072));
  });
});
