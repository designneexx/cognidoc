import { describe, expect, it } from 'vitest';
import type { CorpusPage } from '../corpus/types';
import { toIndexedDocuments } from '../index-store/documents';

/**
 * Преобразование корпуса проверяется по обещаниям, ради которых заведено:
 * индексируется описание, а не файл; сущности несут адрес строк; служебные
 * поля не попадают в текст эмбеддинга.
 */

function page(overrides: Partial<CorpusPage> & { path: string }): CorpusPage {
  return {
    title: overrides.path,
    summary: '',
    text: `описание ${overrides.path}`,
    brief: '',
    nodes: [],
    capabilities: [],
    kind: 'page',
    ...overrides,
  };
}

describe('документы индекса', () => {
  it('индексирует обзор, возможность и страницу с их видом', () => {
    const documents = toIndexedDocuments('proj', [
      page({ path: 'Обзор проекта', kind: 'overview', text: 'обзор проекта' }),
      page({
        path: 'возможность: Проверка',
        kind: 'category',
        title: 'Проверка',
        capabilities: ['Проверка'],
      }),
      page({ path: 'src/a.ts', title: 'A' }),
    ]);

    expect(documents.map((doc) => doc.metadata.kind)).toEqual(['overview', 'category', 'page']);
    expect(documents.map((doc) => doc.metadata.path)).toEqual([
      'Обзор проекта',
      'возможность: Проверка',
      'src/a.ts',
    ]);
  });

  it('кладёт в метаданные проекта и возможности страницы', () => {
    const [document] = toIndexedDocuments('proj', [
      page({ path: 'src/a.ts', capabilities: ['Проверка', 'Кэш'] }),
    ]);

    expect(document?.metadata).toMatchObject({
      projectId: 'proj',
      path: 'src/a.ts',
      kind: 'page',
      capabilities: ['Проверка', 'Кэш'],
    });
  });

  it('берёт в текст описание страницы, а не исходник', () => {
    const [document] = toIndexedDocuments('proj', [
      page({
        path: 'package.json',
        text: 'манифест проекта',
        get raw(): string {
          return '{"scripts":{"build":"esbuild"}}';
        },
      }),
    ]);

    expect(document?.text).toBe('манифест проекта');
    expect(document?.text).not.toContain('esbuild');
  });

  it('индексирует сущность отдельным документом с адресом строк', () => {
    const documents = toIndexedDocuments('proj', [
      page({
        path: 'src/a.ts',
        title: 'Файл A',
        capabilities: ['Проверка'],
        nodes: [
          {
            name: 'checkEvidence',
            kind: 'функция',
            description: 'проверяет доказательства',
            relPath: 'src/a.ts',
            fromLine: 10,
            toLine: 24,
            tags: ['критик'],
            capabilities: ['Проверка'],
          },
        ],
      }),
    ]);

    const entity = documents.find((doc) => doc.metadata.name === 'checkEvidence');

    expect(entity?.metadata).toMatchObject({
      projectId: 'proj',
      path: 'src/a.ts',
      kind: 'page',
      name: 'checkEvidence',
      nodeKind: 'функция',
      relPath: 'src/a.ts',
      fromLine: 10,
      toLine: 24,
      tags: ['критик'],
      capabilities: ['Проверка'],
    });
    expect(entity?.text).toContain('проверяет доказательства');
  });

  it('не выводит из узла связи и доказательства: их в индексе быть не должно', () => {
    const documents = toIndexedDocuments('proj', [
      page({
        path: 'src/a.ts',
        nodes: [
          {
            name: 'run',
            kind: 'функция',
            description: 'запускает',
            relPath: 'src/a.ts',
            fromLine: 1,
            toLine: 3,
            dependencies: [{ name: 'open', relPath: 'src/b.ts', fromLine: 1, toLine: 2 }],
          },
        ],
      }),
    ]);

    const entity = documents.find((doc) => doc.metadata.name === 'run');

    expect(entity?.text).not.toContain('src/b.ts');
    expect(entity?.text).not.toContain('Использует');
  });

  it('исключает служебные поля из текста эмбеддинга', () => {
    const [document] = toIndexedDocuments('proj', [page({ path: 'src/a.ts' })]);

    expect(document?.excludedEmbedMetadataKeys).toContain('path');
    expect(document?.excludedEmbedMetadataKeys).toContain('capabilities');
  });

  it('не индексирует пустой текст: эмбеддинг пустой строки подходит ко всему', () => {
    const documents = toIndexedDocuments('proj', [page({ path: 'src/empty.ts', text: '  ' })]);

    expect(documents).toHaveLength(0);
  });

  it('не индексирует сущность без описания', () => {
    const documents = toIndexedDocuments('proj', [
      page({
        path: 'src/a.ts',
        text: 'описание',
        nodes: [
          {
            name: 'silent',
            kind: 'константа',
            description: '',
            relPath: 'src/a.ts',
            fromLine: 1,
            toLine: 1,
          },
        ],
      }),
    ]);

    expect(documents.some((doc) => doc.metadata.name === 'silent')).toBe(false);
  });

  it('идентификаторы стабильны между прогонами: повторная запись перезапишет те же строки', () => {
    const pages = [page({ path: 'src/a.ts' })];

    expect(toIndexedDocuments('proj', pages).map((doc) => doc.id)).toEqual(
      toIndexedDocuments('proj', pages).map((doc) => doc.id),
    );
  });
});
