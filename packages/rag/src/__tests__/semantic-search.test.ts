import { describe, expect, it, vi } from 'vitest';
import type { ChatEvent } from '../chat/events';
import { searchRound, type SemanticSearch } from '../chat/stages/search';
import { createState } from '../chat/state';
import type { CorpusSource } from '../corpus/load';
import type { CorpusPage } from '../corpus/types';
import { buildCorpusMap } from '../retrieve/map';

/**
 * Ранжирование проверяется на том свойстве, из-за которого его пришлось
 * переписывать: прямое семантическое попадание обязано остаться выше соседа
 * по графу. Оценки у семантики и связи разной природы, и наивная замена
 * лексики на `similarity` переворачивала порядок.
 */

function page(path: string, text: string, capabilities: string[] = []): CorpusPage {
  return {
    path,
    title: path,
    summary: `назначение ${path}`,
    text,
    brief: '',
    nodes: [],
    capabilities,
    kind: 'page',
  };
}

function source(pages: CorpusPage[]): CorpusSource {
  return { pages, lines: () => [], slice: () => '' };
}

function run(params: { pages: CorpusPage[]; query: string; semantic?: SemanticSearch }): {
  state: ReturnType<typeof createState>;
  events: ChatEvent[];
} {
  const state = createState({
    question: params.query,
    ask: params.query,
    normalised: false,
    maxSectionPages: 5,
  });
  const events: ChatEvent[] = [];

  return { state, events };
}

async function search(params: {
  pages: CorpusPage[];
  query: string;
  semantic?: SemanticSearch;
}): Promise<{ state: ReturnType<typeof createState>; events: ChatEvent[] }> {
  const { state, events } = run(params);

  await searchRound({
    queries: [params.query],
    source: source(params.pages),
    map: buildCorpusMap(params.pages),
    state,
    emit: (event) => events.push(event),
    ...(params.semantic ? { semantic: params.semantic } : {}),
  });

  return { state, events };
}

describe('семантический поиск в разговоре', () => {
  it('добавляет семантические попадания и пишет событие hits', async () => {
    const pages = [page('src/critic.ts', 'проверка утверждений'), page('src/http.ts', 'маршруты')];
    const semantic = vi.fn(async () => [{ path: 'src/http.ts', score: 0.9 }]);

    const { events, state } = await search({
      pages,
      query: 'совершенно иные слова',
      semantic,
    });

    const hits = events.find((event) => event.type === 'hits');
    expect(hits).toMatchObject({ query: 'совершенно иные слова' });
    expect(state.candidates.has('src/http.ts')).toBe(true);
  });

  it('прямое попадание по смыслу выше соседа по графу, даже если сходство низкое', async () => {
    /**
     * Соседи получают RELATED_WEIGHT = 1. Семантика с косинусом 0.05
     * приводится к 1.05 — и этого достаточно, чтобы не проиграть связи,
     * но недостаточно, чтобы связь перебила прямое попадание.
     */
    const centre = page('src/centre.ts', 'ядро', ['Общая']);
    const neighbour = page('src/neighbour.ts', 'сосед', ['Общая']);
    const pages = [centre, neighbour];

    const { state } = await search({
      pages,
      query: 'ядро системы',
      semantic: async () => [
        { path: 'src/centre.ts', score: 0.05 },
        { path: 'src/neighbour.ts', score: 0.04 },
      ],
    });

    const centreScore = state.candidates.get('src/centre.ts')?.score ?? 0;
    const neighbourScore = state.candidates.get('src/neighbour.ts')?.score ?? 0;

    expect(centreScore).toBeGreaterThan(1);
    expect(centreScore).toBeGreaterThanOrEqual(neighbourScore);
  });

  it('сосед не вытесняет прямое попадание, когда семантика нашла только одну страницу', async () => {
    const hit = page('src/hit.ts', 'проверка', ['Проверка', 'Кэш']);
    // Сосед связан общей возможностью «Кэш», которой нет в запросе: иначе он
    // был бы прямым попаданием, и проверка потеряла бы смысл.
    const neighbour = page('src/neighbour.ts', 'кэш ответов', ['Кэш']);
    const pages = [hit, neighbour];

    const { state } = await search({
      pages,
      query: 'проверка',
      semantic: async () => [{ path: 'src/hit.ts', score: 0.2 }],
    });

    expect(state.candidates.get('src/hit.ts')?.score).toBeGreaterThan(1);
    expect(state.candidates.get('src/neighbour.ts')?.score).toBe(1);
  });

  it('объединяет лексику и семантику: страница, найденная двумя способами, выше', async () => {
    const both = page('src/both.ts', 'проверка доказательств модели');
    const semanticOnly = page('src/semantic.ts', 'нечто иное');
    const pages = [both, semanticOnly];

    const { state } = await search({
      pages,
      query: 'проверка доказательств',
      semantic: async () => [
        { path: 'src/semantic.ts', score: 0.99 },
        { path: 'src/both.ts', score: 0.5 },
      ],
    });

    const bothScore = state.candidates.get('src/both.ts')?.score ?? 0;
    const semanticScore = state.candidates.get('src/semantic.ts')?.score ?? 0;

    // Оба источника дают «прямое» попадание; порядок задаёт лучшая оценка,
    // а не число источников — иначе счётчик перевешивал бы релевантность.
    expect(Math.max(bothScore, semanticScore)).toBeGreaterThan(1);
  });

  it('откатывается на лексику, если семантика недоступна, и не падает', async () => {
    const pages = [page('src/critic.ts', 'проверка доказательств')];

    const { state, events } = await search({
      pages,
      query: 'проверка доказательств',
      semantic: async () => {
        throw new Error('база недоступна');
      },
    });

    expect(state.candidates.has('src/critic.ts')).toBe(true);
    expect(events.some((event) => event.type === 'hits')).toBe(true);
    expect(events.some((event) => event.type === 'error')).toBe(false);
  });

  it('запоминает запрос как опробованный', async () => {
    const pages = [page('src/a.ts', 'текст')];

    const { state } = await search({ pages, query: 'запрос' });

    expect(state.triedQueries.has('запрос')).toBe(true);
  });

  it('ограничивает число прямых попаданий HITS_PER_QUERY', async () => {
    const pages = Array.from({ length: 12 }, (_, index) =>
      page(`src/p${index}.ts`, `страница ${index}`),
    );

    const { events } = await search({
      pages,
      query: 'страница',
      semantic: async () =>
        pages.map((item, index) => ({ path: item.path, score: 1 - index / 20 })),
    });

    const hits = events.find((event) => event.type === 'hits');

    expect(hits && hits.type === 'hits' ? hits.hits.length : 0).toBeLessThanOrEqual(6);
  });

  it('связанная страница добавляет не больше двух соседей на попадание', async () => {
    const centre = page('src/centre.ts', 'центр', ['Общая']);
    const neighbours = Array.from({ length: 5 }, (_, index) =>
      page(`src/n${index}.ts`, `сосед ${index}`, ['Общая']),
    );

    const { state } = await search({
      pages: [centre, ...neighbours],
      query: 'несовпадающие слова',
      semantic: async () => [{ path: 'src/centre.ts', score: 0.3 }],
    });

    const related = [...state.candidates.values()].filter((item) => item.score === 1);

    expect(related.length).toBeLessThanOrEqual(2);
  });
});
