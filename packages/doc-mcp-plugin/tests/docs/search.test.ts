import { describe, expect, it } from 'vitest';
import { buildIndex } from '../../src/docs/load';
import { resolveNode, search } from '../../src/docs/search';
import type { Doc, DocNode, DocPage } from '../../src/docs/types';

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

describe('search', () => {
  it('находит сущность по имени', () => {
    const found = search(
      index([page({ relPath: 'a.ts', nodes: [node({ name: 'loadConfig' })] })]),
      'loadConfig',
      10,
    );

    expect(found.some((hit) => hit.entry?.node.name === 'loadConfig')).toBe(true);
  });

  it('находит страницу по назначению, когда имя файла в запросе не встречается', () => {
    const found = search(
      index([
        page({
          relPath: 'packages/rag/src/answer.ts',
          purpose: 'Собирает ответ на вопрос пользователя по выбранным страницам корпуса',
        }),
      ]),
      'ответ пользователю',
      10,
    );

    expect(found.some((hit) => hit.kind === 'page')).toBe(true);
  });

  it('сопоставляет по префиксу без стеммера', () => {
    // «конфиг» должно находить «конфигурация» — на этом держится вся простота.
    const found = search(
      index([page({ relPath: 'config.ts', purpose: 'Читает конфигурацию из окружения' })]),
      'конфиг',
      10,
    );

    expect(found.length).toBeGreaterThan(0);
  });

  it('возвращает пустой список на запрос без слов', () => {
    expect(search(index([page({ relPath: 'a.ts' })]), '   ', 10)).toEqual([]);
  });

  it('соблюдает лимит', () => {
    const pages = Array.from({ length: 30 }, (_, position) =>
      page({ relPath: `file${position}.ts`, purpose: 'общая конфигурация проекта' }),
    );

    expect(search(index(pages), 'конфигурация проект', 5)).toHaveLength(5);
  });
});

describe('resolveNode', () => {
  it('возвращает все совпадения, когда имя неоднозначно', () => {
    // Одноимённые сущности объявлены в разных файлах — это и есть случай
    // `build` из core и `build` из cli, которых в корпусе 62 пары.
    const found = resolveNode(
      index([
        page({ relPath: 'a.ts', nodes: [node({ name: 'build', relPath: 'a.ts' })] }),
        page({ relPath: 'b.ts', nodes: [node({ name: 'build', relPath: 'b.ts' })] }),
      ]),
      'build',
    );

    expect(found).toHaveLength(2);
  });

  it('сужает по файлу объявления', () => {
    const found = resolveNode(
      index([
        page({ relPath: 'a.ts', nodes: [node({ name: 'build', relPath: 'a.ts' })] }),
        page({ relPath: 'b.ts', nodes: [node({ name: 'build', relPath: 'b.ts' })] }),
      ]),
      'build',
      'b.ts',
    );

    expect(found).toHaveLength(1);
    expect(found[0]?.node.relPath).toBe('b.ts');
  });

  it('находит сущность, разобранную не на своей странице', () => {
    // 23 узла в реальном корпусе лежат на чужой странице: искать надо по обеим.
    const found = resolveNode(
      index([
        page({
          relPath: 'config.ts',
          nodes: [node({ name: 'createProvider', relPath: 'provider.ts' })],
        }),
      ]),
      'createProvider',
      'config.ts',
    );

    expect(found).toHaveLength(1);
  });

  it('возвращает пусто для неизвестного имени', () => {
    expect(resolveNode(index([page({ relPath: 'a.ts' })]), 'нет-такого')).toEqual([]);
  });
});
