import { describe, expect, it } from 'vitest';
import type { CorpusPage } from '../corpus/types';
import { contextFit, intentsOf, rankWithContext, roleOf } from '../retrieve/rank';

/**
 * Контекстное ранжирование проверяется по двум обещаниям: оно разводит
 * близких соседей по намерению вопроса и не может ни вытеснить сильное
 * попадание, ни добавить страницу, которой поиск не нашёл.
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

describe('роль страницы', () => {
  it('отличает корневой манифест от пакетного', () => {
    expect(roleOf(page({ path: 'package.json' }))).toBe('root-manifest');
    expect(roleOf(page({ path: 'packages/core/package.json' }))).toBe('manifest');
  });

  it('узнаёт тесты, документацию, интерфейс и CLI по пути', () => {
    expect(roleOf(page({ path: 'src/a.test.ts' }))).toBe('test');
    expect(roleOf(page({ path: 'src/__tests__/a.ts' }))).toBe('test');
    expect(roleOf(page({ path: 'README.md' }))).toBe('docs');
    expect(roleOf(page({ path: 'packages/web-docs/src/Sidebar.tsx' }))).toBe('frontend');
    expect(roleOf(page({ path: 'packages/cli/src/cli.ts' }))).toBe('cli');
    expect(roleOf(page({ path: 'packages/core/src/engine.ts' }))).toBe('source');
  });
});

describe('намерение вопроса', () => {
  it('понимает словоформы, а не точные слова', () => {
    expect([...intentsOf('как запустить генерацию')]).toContain('run');
    expect([...intentsOf('команда сборки документации')]).toEqual(
      expect.arrayContaining(['run', 'docs']),
    );
    expect([...intentsOf('как устроен граф зависимостей')]).toContain('graph');
  });

  it('не находит намерения там, где его нет', () => {
    expect(intentsOf('что делает sidebar').size).toBe(0);
  });
});

describe('ранжирование с контекстом', () => {
  const root = page({ path: 'package.json' });
  const pkg = page({ path: 'packages/core/package.json' });

  it('поднимает корневой манифест выше пакетного при вопросе о запуске', () => {
    const hits = [
      { page: pkg, score: 1.9 },
      { page: root, score: 1.85 },
    ];

    expect(rankWithContext(hits, 'какой командой запустить генерацию')[0]?.page).toBe(root);
  });

  it('не меняет порядок, когда вопрос не про роль файла', () => {
    const hits = [
      { page: pkg, score: 1.9 },
      { page: root, score: 1.8 },
    ];

    expect(rankWithContext(hits, 'описание sidebar и кнопок')[0]?.page).toBe(pkg);
  });

  it('не даёт контексту перебить заметно более сильное попадание', () => {
    const hits = [
      { page: page({ path: 'packages/core/src/engine.ts' }), score: 2 },
      { page: root, score: 1 },
    ];

    expect(rankWithContext(hits, 'какой командой запустить генерацию')[0]?.page.path).toBe(
      'packages/core/src/engine.ts',
    );
  });

  it('не добавляет страниц: на выходе ровно то, что пришло', () => {
    const hits = [{ page: pkg, score: 1.5 }];

    expect(rankWithContext(hits, 'как запустить сборку')).toHaveLength(1);
  });

  it('при равной итоговой оценке сохраняет исходный порядок', () => {
    const first = page({ path: 'packages/a/src/one.ts' });
    const second = page({ path: 'packages/a/src/two.ts' });
    const hits = [
      { page: first, score: 1.5 },
      { page: second, score: 1.5 },
    ];

    expect(rankWithContext(hits, 'как устроен механизм').map((hit) => hit.page)).toEqual([
      first,
      second,
    ]);
  });

  it('поправка ограничена: контекст не больше доли шкалы релевантности', () => {
    const fit = contextFit(root, intentsOf('какой командой запустить'));
    expect(fit).toBeLessThanOrEqual(1);
    expect(fit).toBeGreaterThan(0.5);
  });
});
