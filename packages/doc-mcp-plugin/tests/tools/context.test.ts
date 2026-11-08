import { describe, expect, it } from 'vitest';
import { buildIndex } from '../../src/docs/load';
import type { Doc, DocNode, DocPage } from '../../src/docs/types';
import { buildFileContext, renderFileContext } from '../../src/tools/context';

function node(partial: Partial<DocNode> & { name: string }): DocNode {
  return {
    kind: 'функция',
    description: 'описание',
    relPath: 'a.ts',
    fromLine: 1,
    toLine: 2,
    ...partial,
  };
}

function page(partial: Partial<DocPage> & { relPath: string }): DocPage {
  return {
    name: partial.relPath,
    title: partial.relPath,
    groups: [],
    kind: 'mechanism',
    layer: 1,
    purpose: `назначение ${partial.relPath}`,
    ...partial,
  };
}

function index(pages: DocPage[]) {
  const doc: Doc = {
    project: 'test',
    purpose: 'для тестов',
    generatedAt: '2026-01-01T00:00:00.000Z',
    overview: 'обзор',
    pages: Object.fromEntries(pages.map((item) => [item.relPath, item])),
  };

  return buildIndex(doc);
}

describe('buildFileContext', () => {
  it('находит зависимых через граф сущностей, когда уровня файла нет', () => {
    // Ровно та дыра, ради которой связи читаются из двух мест: `usedBy`
    // заполнен у 68 страниц из 112, а `nodes[].dependents` — почти всегда.
    const context = buildFileContext(
      index([
        page({
          relPath: 'core.ts',
          nodes: [
            node({
              name: 'core',
              relPath: 'core.ts',
              dependents: [{ name: 'user', relPath: 'user.ts', fromLine: 1, toLine: 2 }],
            }),
          ],
        }),
        page({ relPath: 'user.ts' }),
      ]),
      'core.ts',
    );

    expect(context?.usedBy.map((item) => item.relPath)).toEqual(['user.ts']);
  });

  it('объединяет связи уровня файла и уровня сущностей без дублей', () => {
    const context = buildFileContext(
      index([
        page({
          relPath: 'core.ts',
          usedBy: [{ relPath: 'user.ts', purpose: 'использует' }],
          nodes: [
            node({
              name: 'core',
              relPath: 'core.ts',
              dependents: [{ name: 'user', relPath: 'user.ts', fromLine: 1, toLine: 2 }],
            }),
          ],
        }),
        page({ relPath: 'user.ts' }),
      ]),
      'core.ts',
    );

    expect(context?.usedBy).toHaveLength(1);
  });

  it('не считает связью ссылку файла на самого себя', () => {
    const context = buildFileContext(
      index([
        page({
          relPath: 'self.ts',
          nodes: [
            node({
              name: 'a',
              relPath: 'self.ts',
              dependents: [{ name: 'b', relPath: 'self.ts', fromLine: 5, toLine: 6 }],
            }),
          ],
        }),
      ]),
      'self.ts',
    );

    expect(context?.usedBy).toHaveLength(0);
  });

  it('сортирует ключевые сущности по числу зависимых файлов', () => {
    const context = buildFileContext(
      index([
        page({
          relPath: 'core.ts',
          nodes: [
            node({
              name: 'rare',
              relPath: 'core.ts',
              dependents: [{ name: 'x', relPath: 'x.ts', fromLine: 1, toLine: 2 }],
            }),
            node({
              name: 'popular',
              relPath: 'core.ts',
              dependents: [
                { name: 'x', relPath: 'x.ts', fromLine: 1, toLine: 2 },
                { name: 'y', relPath: 'y.ts', fromLine: 1, toLine: 2 },
              ],
            }),
          ],
        }),
      ]),
      'core.ts',
    );

    expect(context?.hotEntities[0]?.name).toBe('popular');
    expect(context?.hotEntities[0]?.dependents).toBe(2);
  });

  it('предупреждает, что отсутствие зависимостей не доказано', () => {
    const context = buildFileContext(index([page({ relPath: 'lonely.ts' })]), 'lonely.ts');

    expect(context?.warnings.length).toBeGreaterThan(0);
    expect(context?.warnings[0]).toContain('не считай отсутствие зависимостей доказанным');
  });

  it('возвращает undefined для файла вне корпуса', () => {
    expect(buildFileContext(index([page({ relPath: 'a.ts' })]), 'нет.ts')).toBeUndefined();
  });
});

describe('renderFileContext', () => {
  it('показывает проверенные утверждения с адресами доказательств', () => {
    const context = buildFileContext(
      index([
        page({
          relPath: 'a.ts',
          claims: [
            {
              statement: 'читает окружение',
              evidence: [{ relPath: 'a.ts', fromLine: 3, toLine: 9 }],
            },
          ],
        }),
      ]),
      'a.ts',
    );

    const text = renderFileContext(context!);

    expect(text).toContain('Проверено против кода');
    expect(text).toContain('a.ts:3-9');
  });

  it('показывает предупреждение об отсутствии связей', () => {
    const text = renderFileContext(buildFileContext(index([page({ relPath: 'a.ts' })]), 'a.ts')!);

    expect(text).toContain('Предупреждения');
  });
});
