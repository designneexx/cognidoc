import { describe, expect, it } from 'vitest';
import { buildPipeline, wantsPipeline } from '../chat/pipeline';
import type { CorpusPage } from '../corpus/types';

/**
 * Граф пайплайна проверяется на том, ради чего он существует: показать
 * порядок работы по фактам из документации, а не по догадке модели.
 */

function page(
  path: string,
  nodes: {
    name: string;
    kind?: string;
    label?: string;
    dependencies?: [string, string][];
  }[],
): CorpusPage {
  return {
    path,
    title: path,
    summary: '',
    text: '',
    brief: '',
    kind: 'page',
    capabilities: [],
    nodes: nodes.map((node) => ({
      name: node.name,
      kind: node.kind ?? 'функция',
      description: `про ${node.name}`,
      label: node.label,
      relPath: path,
      fromLine: 1,
      toLine: 2,
      dependencies: (node.dependencies ?? []).map(([name, relPath]) => ({
        name,
        relPath,
        fromLine: 1,
        toLine: 2,
      })),
      dependents: [],
    })),
  } as unknown as CorpusPage;
}

describe('граф пайплайна', () => {
  const entry = page('src/entry.ts', [
    { name: 'handleClick', dependencies: [['runChat', 'src/session.ts']] },
  ]);
  const session = page('src/session.ts', [
    { name: 'runChat', dependencies: [['search', 'src/search.ts']] },
  ]);
  const search = page('src/search.ts', [{ name: 'search' }]);

  const all = [entry, session, search];

  it('строит шаги по порядку зависимостей: самодостаточное внизу', () => {
    const pipeline = buildPipeline({ pages: all, allPages: all });
    const layerOf = new Map(pipeline.nodes.map((node) => [node.label, node.layer]));

    expect(layerOf.get('search')).toBe(0);
    expect(layerOf.get('runChat')).toBe(1);
    expect(layerOf.get('handleClick')).toBe(2);
  });

  it('строит рёбра только между своими шагами', () => {
    const pipeline = buildPipeline({ pages: all, allPages: all });

    expect(pipeline.edges).toHaveLength(2);
    expect(pipeline.edges.map((edge) => edge.id)).toContain(
      `step:src/entry.ts::handleClick->step:src/session.ts::runChat`,
    );
  });

  it('не пускает на граф типы, константы и интерфейсы', () => {
    /**
     * «Сначала объявлен тип, потом вызвана функция» — не пайплайн, а
     * оглавление файла. На графе остаются только шаги работы.
     */
    const withTypes = [
      page('src/types.ts', [
        { name: 'Config', kind: 'тип' },
        { name: 'LIMIT', kind: 'константа' },
        { name: 'run', kind: 'функция' },
      ]),
      page('src/b.ts', [{ name: 'main', kind: 'функция' }]),
    ];
    const pipeline = buildPipeline({ pages: withTypes, allPages: withTypes });

    expect(pipeline.nodes.map((node) => node.label).sort()).toEqual(['main', 'run']);
  });

  it('не строит граф из одного шага: порядок из одного элемента не виден', () => {
    const single = [page('src/a.ts', [{ name: 'only' }])];

    expect(buildPipeline({ pages: single, allPages: single }).nodes).toEqual([]);
  });

  it('не зацикливается на кольцевых зависимостях', () => {
    const loop = [
      page('src/a.ts', [{ name: 'a', dependencies: [['b', 'src/b.ts']] }]),
      page('src/b.ts', [{ name: 'b', dependencies: [['a', 'src/a.ts']] }]),
    ];
    const pipeline = buildPipeline({ pages: loop, allPages: loop });

    expect(pipeline.nodes).toHaveLength(2);
    for (const node of pipeline.nodes) expect(Number.isFinite(node.layer)).toBe(true);
  });

  it('узнаёт вопрос про порядок работы', () => {
    expect(wantsPipeline('распиши полный пайплайн запроса', 'fact')).toBe(true);
    expect(wantsPipeline('что происходит когда я нажимаю кнопку', 'fact')).toBe(true);
    expect(wantsPipeline('где хранится ключ модели', 'fact')).toBe(false);
  });

  it('строит граф для вопроса «как сделать» даже без слова «пайплайн»', () => {
    expect(wantsPipeline('как добавить новый режим', 'howto')).toBe(true);
  });
});
