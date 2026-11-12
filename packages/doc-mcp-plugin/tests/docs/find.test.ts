import { describe, expect, it, vi } from 'vitest';
import { findHits, hitsOfFragments, type Fragment } from '../../src/docs/find';
import { buildIndex } from '../../src/docs/load';
import type { Doc, DocNode, DocPage } from '../../src/docs/types';

/**
 * `docs_find` проверяется по обещанию, ради которого его перевели на семантику:
 * поиск отвечает по смыслу, но контракт, формат и откат на слова остаются
 * прежними. Без базы инструмент обязан работать ровно как раньше.
 */

function node(partial: Partial<DocNode> & { name: string }): DocNode {
  return {
    kind: 'функция',
    description: partial.name,
    relPath: 'src/a.ts',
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

function doc(pages: DocPage[]): Doc {
  return {
    project: 'test',
    purpose: 'тесты',
    generatedAt: '2026-01-01T00:00:00.000Z',
    overview: 'обзор',
    pages: Object.fromEntries(pages.map((item) => [item.relPath, item])),
  };
}

const index = buildIndex(
  doc([
    page({
      relPath: 'src/critic.ts',
      purpose: 'проверяет утверждения модели',
      nodes: [node({ name: 'checkEvidence', relPath: 'src/critic.ts' })],
    }),
  ]),
);

describe('семантический поиск в docs_find', () => {
  it('находит сущность по паре «файл + имя» и отдаёт попадание в прежнем виде', async () => {
    const fragments: Fragment[] = [
      { path: 'src/critic.ts', score: 0.8, name: 'checkEvidence', relPath: 'src/critic.ts' },
    ];

    const { hits, source } = await findHits({
      index,
      query: 'кто проверяет доказательства',
      limit: 12,
      semantic: async () => fragments,
    });

    expect(source).toBe('semantic');
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({ kind: 'node', pagePath: 'src/critic.ts' });
    expect(hits[0]?.entry?.node.name).toBe('checkEvidence');
  });

  it('отдаёт страницу, если фрагмент не про сущность', async () => {
    const { hits } = await findHits({
      index,
      query: 'проверка',
      limit: 12,
      semantic: async () => [{ path: 'src/critic.ts', score: 0.5 }],
    });

    expect(hits[0]).toMatchObject({ kind: 'page', pagePath: 'src/critic.ts' });
  });

  it('пропускает фрагмент, если сущности с таким адресом нет в индексе', async () => {
    const { hits, source } = await findHits({
      index,
      query: 'что-то',
      limit: 12,
      semantic: async () => [
        { path: 'src/critic.ts', score: 0.9, name: 'ghost', relPath: 'src/critic.ts' },
      ],
    });

    // Семантика дала только несуществующую сущность → честный откат на слова,
    // а не пустой ответ при рабочей документации.
    expect(hits.every((hit) => hit.kind !== 'node' || hit.entry?.node.name !== 'ghost')).toBe(true);
    expect(source).toBe('lexical');
  });

  it('откатывается на слова, когда база падает', async () => {
    const { hits, source } = await findHits({
      index,
      query: 'проверяет утверждения',
      limit: 12,
      semantic: async () => {
        throw new Error('connection refused');
      },
    });

    expect(source).toBe('lexical');
    expect(hits.length).toBeGreaterThan(0);
  });

  it('работает по словам, когда семантика не подключена', async () => {
    const { hits, source } = await findHits({ index, query: 'checkEvidence', limit: 12 });

    expect(source).toBe('lexical');
    expect(hits.some((hit) => hit.entry?.node.name === 'checkEvidence')).toBe(true);
  });

  it('огрaничивает выдачу запрошенным лимитом и убирает повторы', async () => {
    const semantic = vi.fn(async () => [
      { path: 'src/critic.ts', score: 0.9, name: 'checkEvidence', relPath: 'src/critic.ts' },
      { path: 'src/critic.ts', score: 0.8, name: 'checkEvidence', relPath: 'src/critic.ts' },
      { path: 'src/critic.ts', score: 0.7 },
      { path: 'src/critic.ts', score: 0.6 },
    ]);

    const { hits } = await findHits({ index, query: 'проверка', limit: 2, semantic });

    expect(hits.length).toBeLessThanOrEqual(2);
    expect(new Set(hits.map((hit) => `${hit.pagePath}:${hit.entry?.key ?? ''}`)).size).toBe(
      hits.length,
    );
  });

  it('не смешивает сущности разных файлов с одинаковым именем', () => {
    const twoFiles = buildIndex(
      doc([
        page({
          relPath: 'src/a.ts',
          nodes: [node({ name: 'SYSTEM', relPath: 'src/a.ts' })],
        }),
        page({
          relPath: 'src/b.ts',
          nodes: [node({ name: 'SYSTEM', relPath: 'src/b.ts' })],
        }),
      ]),
    );

    const hits = hitsOfFragments(
      twoFiles,
      [{ path: 'src/b.ts', score: 0.9, name: 'SYSTEM', relPath: 'src/b.ts' }],
      5,
    );

    expect(hits).toHaveLength(1);
    expect(hits[0]?.entry?.node.relPath).toBe('src/b.ts');
  });
});
