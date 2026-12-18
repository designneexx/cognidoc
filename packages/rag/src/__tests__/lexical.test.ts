import { describe, expect, it } from 'vitest';
import type { CorpusPage } from '../corpus/types';
import { lexicalScores, stemsOf } from '../retrieve/lexical';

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

  it('возвращает пусто, если совпадений нет: решает вызывающий, а не догадка', () => {
    expect(lexicalScores('совершенно посторонние слова', pages)).toEqual([]);
  });
});

describe('технические имена в лексическом поиске', () => {
  function named(path: string, name: string): CorpusPage {
    return page({
      path,
      nodes: [{ name, relPath: path, kind: 'function', description: '', fromLine: 1, toLine: 2 }],
    });
  }

  it('точное имя отличается от других create* даже без подробной документации', () => {
    const unrelated = named('src/index.ts', 'createIndex');
    const expected = named('src/wiki.ts', 'createWiki');
    const hits = lexicalScores('Что делает createWiki?', [unrelated, expected]);
    expect(hits[0]?.page).toBe(expected);
    expect(hits[0]!.score).toBeGreaterThan(hits.find((hit) => hit.page === unrelated)?.score ?? 0);
  });

  it('находит часть camelCase и PascalCase, сохраняя полное имя', () => {
    const expected = named('src/settings.ts', 'requestTimeoutMs');
    expect(lexicalScores('timeout', [expected])[0]?.page).toBe(expected);
    expect(lexicalScores('requestTimeoutMs', [expected])[0]?.page).toBe(expected);
    const client = named('src/client.ts', 'HTTPServer');
    expect(lexicalScores('server', [client])[0]?.page).toBe(client);
    expect(lexicalScores('HTTP', [client])[0]?.page).toBe(client);
  });

  it('не смешивает английские слова с общими первыми пятью буквами', () => {
    const expected = page({ path: 'a.ts', text: 'classification' });
    const unrelated = page({ path: 'b.ts', text: 'classroom' });
    expect(lexicalScores('classification', [unrelated, expected]).map((hit) => hit.page)).toEqual([
      expected,
    ]);
  });

  it('сохраняет русские словоформы и имена с подчёркиваниями', () => {
    const expected = page({ path: 'src/start.ts', text: 'Запуск генератора. request_timeout_ms' });
    expect(lexicalScores('Как запустить?', [expected])[0]?.page).toBe(expected);
    expect(lexicalScores('timeout', [expected])[0]?.page).toBe(expected);
  });
});
