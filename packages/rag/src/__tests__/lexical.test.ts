import { describe, expect, it } from 'vitest';
import type { CorpusPage } from '../corpus/types';
import { applyQuota, lexicalScores, stemsOf } from '../retrieve/lexical';

/**
 * Отбор по словам проверяется на тех свойствах, из-за которых его пришлось
 * переписать: он не должен отдавать выбор одному виду единиц и не должен
 * предпочитать длинное название короткому.
 */

function page(overrides: Partial<CorpusPage> & { path: string }): CorpusPage {
  return {
    title: overrides.path,
    summary: '',
    text: '',
    brief: '',
    nodes: [],
    capabilities: [],
    kind: 'page',
    ...overrides,
  };
}

function category(name: string): CorpusPage {
  return page({
    path: `возможность: ${name}`,
    title: name,
    summary: 'признак объединения',
    kind: 'category',
    capabilities: [name],
  });
}

describe('основы слов', () => {
  it('сводит падежи и виды к одной основе', () => {
    expect(stemsOf('выдумывание выдумка выдумки')).toEqual(['выдумыван', 'выдумк', 'выдумк']);
  });

  it('отбрасывает короткие слова: они дают совпадения на пустом месте', () => {
    expect(stemsOf('как и что')).toEqual([]);
  });
});

describe('отбор по словам', () => {
  const pages: CorpusPage[] = [
    page({
      path: 'src/critic.ts',
      title: 'Критик',
      summary: 'проверяет утверждения модели',
      capabilities: ['Проверка ответов модели'],
      nodes: [
        {
          name: 'checkClaim',
          kind: 'функция',
          description: 'проверяет',
          relPath: 'src/critic.ts',
          fromLine: 1,
          toLine: 2,
        },
      ],
    }),
    category('Проверка ответов модели и кэширование результатов обращения к модели'),
    page({ path: 'src/http.ts', title: 'HTTP', summary: 'маршруты' }),
  ];

  it('находит единицы по совпадению с путём, возможностью и описанием', () => {
    const scored = lexicalScores('чем проверяются утверждения модели', pages);

    expect(scored.map((item) => item.page.path)).toContain('src/critic.ts');
  });

  it('не считает имя возможности трижды: путь, название и возможность — одна строка', () => {
    const name = 'Проверка ответов модели';
    const one = category(name);

    // Три основы по весу названия (8) — и всё. Если бы у возможности
    // считались ещё путь и возможность, вышло бы 24+18+18: в реальном
    // корпусе именно это вытесняло страницы из выдачи.
    expect(lexicalScores(name, [one])[0]?.score).toBe(24);
  });

  it('оставляет страницу рядом с возможностью, а не за ней', () => {
    const scored = lexicalScores('модели проверка', pages);
    const top = applyQuota(scored, { category: 1, page: 2, overview: 0 });

    expect(top.map((item) => item.kind)).toContain('category');
    expect(top.map((item) => item.kind)).toContain('page');
  });

  it('возвращает пусто, если совпадений нет: решает вызывающий, а не догадка', () => {
    expect(lexicalScores('совершенно посторонние слова', pages)).toEqual([]);
  });
});

describe('квота по видам', () => {
  it('не позволяет возможностям занять всю выборку', () => {
    const scored = [
      ...[1, 2, 3, 4].map((index) => ({ page: category(`Возможность ${index}`), score: 100 })),
      { page: page({ path: 'src/a.ts' }), score: 10 },
    ];

    const selected = applyQuota(scored, { category: 1, page: 2, overview: 0 });

    expect(selected.map((item) => item.kind).sort()).toEqual(['category', 'page']);
  });

  it('сохраняет порядок релевантности внутри вида', () => {
    const scored = [
      { page: page({ path: 'src/high.ts' }), score: 50 },
      { page: page({ path: 'src/low.ts' }), score: 10 },
    ];

    expect(applyQuota(scored, { category: 0, page: 2, overview: 0 }).map((p) => p.path)).toEqual([
      'src/high.ts',
      'src/low.ts',
    ]);
  });
});
