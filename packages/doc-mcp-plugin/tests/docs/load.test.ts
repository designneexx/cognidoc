import { describe, expect, it } from 'vitest';
import { buildIndex } from '../../src/docs/load';
import type { Doc, DocNode, DocPage } from '../../src/docs/types';

/**
 * Фикстуры собираются вручную, а не читаются из настоящей документации.
 *
 * Тест не должен зависеть от того, что сейчас лежит в
 * `philosophy-represenation/`: корпус перегенерируется, и тест, привязанный к
 * конкретным файлам, начнёт падать не потому, что код сломался.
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

function doc(pages: DocPage[]): Doc {
  return {
    project: 'test',
    purpose: 'для тестов',
    generatedAt: '2026-01-01T00:00:00.000Z',
    overview: 'обзор',
    pages: Object.fromEntries(pages.map((item) => [item.relPath, item])),
  };
}

describe('buildIndex', () => {
  it('собирает узлы всех страниц и индексирует их по имени', () => {
    const index = buildIndex(
      doc([
        page({ relPath: 'a.ts', nodes: [node({ name: 'alpha' })] }),
        page({ relPath: 'b.ts', nodes: [node({ name: 'beta' })] }),
      ]),
    );

    expect(index.pages).toHaveLength(2);
    expect(index.nodes).toHaveLength(2);
    expect(index.nodesByName.get('alpha')).toHaveLength(1);
  });

  it('сохраняет оба совпадения для одинаковых имён в разных файлах', () => {
    const index = buildIndex(
      doc([
        page({ relPath: 'a.ts', nodes: [node({ name: 'SYSTEM', relPath: 'a.ts' })] }),
        page({ relPath: 'b.ts', nodes: [node({ name: 'SYSTEM', relPath: 'b.ts' })] }),
      ]),
    );

    const found = index.nodesByName.get('SYSTEM') ?? [];

    expect(found).toHaveLength(2);
    expect(new Set(found.map((entry) => entry.node.relPath))).toEqual(new Set(['a.ts', 'b.ts']));
  });

  it('сворачивает повтор одного и того же узла в одном разборе', () => {
    const index = buildIndex(
      doc([page({ relPath: 'a.ts', nodes: [node({ name: 'dup' }), node({ name: 'dup' })] })]),
    );

    expect(index.nodesByName.get('dup')).toHaveLength(1);
  });

  it('ключ узла включает файл объявления, а не только имя', () => {
    const index = buildIndex(
      doc([page({ relPath: 'page.ts', nodes: [node({ name: 'external', relPath: 'other.ts' })] })]),
    );

    expect(index.nodes[0]?.key).toBe('other.ts#external');
  });

  it('не падает на странице без узлов', () => {
    const index = buildIndex(doc([page({ relPath: 'empty.ts' })]));

    expect(index.nodes).toHaveLength(0);
    expect(index.nodesByName.size).toBe(0);
  });
});
