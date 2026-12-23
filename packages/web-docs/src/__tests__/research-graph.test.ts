import { describe, expect, it } from 'vitest';
import type { ChatEvent } from '../ask/chat';
import { recordResearchGraph } from '../ask/researchGraph';

const reading = (
  path: string,
  state: 'ok' | 'missing' | 'unreadable' = 'ok',
): Extract<ChatEvent, { type: 'reading' }> => ({
  type: 'reading',
  path,
  chars: 10,
  truncated: false,
  source: { state, chars: 10 },
});
const file = (
  path: string,
  edges: { from: string; to: string; reason: string }[] = [],
): Extract<ChatEvent, { type: 'research-file' }> => ({
  type: 'research-file',
  path,
  round: 2,
  stage: 'documentation',
  description: `Описание ${path}`,
  edges,
});

describe('граф материалов ответа', () => {
  it('сохраняет измерение файла при обновлении описания и уточняет его при повторном чтении', () => {
    const initial = reading('a.ts');
    const first = recordResearchGraph(undefined, {
      ...initial,
      source: { ...initial.source, codeLines: 3 },
    });
    const next = recordResearchGraph(first, file('a.ts'));
    expect(next.nodes[0]?.codeLines).toBe(3);
    const refreshed = recordResearchGraph(next, {
      ...initial,
      source: { ...initial.source, codeLines: 6 },
    });
    expect(refreshed.nodes).toEqual([{ ...next.nodes[0], codeLines: 6 }]);
    const cached = recordResearchGraph(refreshed, {
      ...file('b.ts'),
      stage: 'cache',
      codeLines: 0,
    });
    expect(
      recordResearchGraph(JSON.parse(JSON.stringify(cached)), reading('b.ts')).nodes.map(
        (n) => n.codeLines,
      ),
    ).toEqual([6, 0]);
    expect(first.nodes[0]?.codeLines).toBe(3);
  });

  it('сохраняет порядок чтения и не добавляет непрочитанные зависимости', () => {
    let graph = recordResearchGraph(undefined, reading('src/a.ts'));
    graph = recordResearchGraph(
      graph,
      file('src/a.ts', [
        { from: 'src/a.ts', to: 'src/b.ts', reason: 'Вызов B' },
        { from: 'src/a.ts', to: 'never-read.ts', reason: 'Не прочитана' },
      ]),
    );
    expect(graph.nodes.map((node) => node.path)).toEqual(['src/a.ts']);
    expect(graph.edges).toEqual([]);
    graph = recordResearchGraph(graph, reading('src/b.ts'));
    expect(graph.nodes.map((node) => [node.path, node.order])).toEqual([
      ['src/a.ts', 1],
      ['src/b.ts', 2],
    ]);
    expect(graph.edges).toEqual([
      {
        source: 'src/a.ts',
        target: 'src/b.ts',
        kind: 'sequence',
        reason: 'Порядок первого чтения',
      },
      { source: 'src/a.ts', target: 'src/b.ts', kind: 'dependency', reason: 'Вызов B' },
    ]);
  });

  it('обновляет описание после анализа и кеша без дублей и изменения порядка', () => {
    let graph = recordResearchGraph(undefined, reading('src\\a.ts'));
    graph = recordResearchGraph(graph, reading('b.ts'));
    graph = recordResearchGraph(graph, file('./src/a.ts'));
    graph = recordResearchGraph(graph, {
      ...file('src/a.ts'),
      stage: 'cache',
      description: 'Сохранённое описание',
    });
    graph = recordResearchGraph(graph, reading('src/a.ts'));
    expect(graph.nodes).toHaveLength(2);
    expect(graph.nodes[0]).toMatchObject({
      path: 'src/a.ts',
      order: 1,
      stage: 'cache',
      description: 'Сохранённое описание',
    });
    expect(graph.nodes[1]?.order).toBe(2);
  });

  it('добавляет проверенные находки только к существующим узлам', () => {
    let graph = recordResearchGraph(undefined, reading('a.ts'));
    const finding = {
      type: 'research',
      kind: 'finding',
      round: 2,
      paths: ['a.ts', 'mentioned.ts'],
      note: 'Назначение из исследования',
    } as const;
    graph = recordResearchGraph(graph, { ...finding, paths: [...finding.paths] });
    graph = recordResearchGraph(graph, { ...finding, paths: [...finding.paths] });
    expect(graph.nodes).toHaveLength(1);
    expect(graph.nodes[0]?.findings).toEqual([finding.note]);
  });

  it('обновляет ожидающий узел выводом модели, сохраняя первое чтение и его раунд', () => {
    const edges = [{ from: 'a.ts', to: 'b.ts', reason: 'Вызывает B' }];
    let graph = recordResearchGraph(undefined, reading('a.ts'));
    graph = recordResearchGraph(graph, {
      ...file('a.ts', edges),
      round: 1,
      stage: 'source',
      descriptionKind: 'pending',
      description: '',
    });
    graph = recordResearchGraph(graph, reading('b.ts'));
    const originalEdges = graph.edges;
    const description =
      'Функция A проверяет аргументы и вызывает B.\nОшибки передаются вызывающему коду.';
    graph = recordResearchGraph(graph, {
      ...file('a.ts', edges),
      round: 3,
      stage: 'source',
      descriptionKind: 'research',
      description,
    });
    expect(graph.nodes).toHaveLength(2);
    expect(graph.nodes[0]).toMatchObject({
      id: 'a.ts',
      order: 1,
      round: 1,
      descriptionKind: 'research',
      description,
    });
    expect(graph.nodes[1]?.order).toBe(2);
    expect(graph.edges).toEqual(originalEdges);

    for (const descriptionKind of ['metadata', 'pending'] as const) {
      graph = recordResearchGraph(graph, {
        ...file('a.ts', edges),
        round: 4,
        stage: descriptionKind === 'metadata' ? 'cache' : 'source',
        descriptionKind,
        description: 'Краткая служебная запись',
      });
      expect(graph.nodes[0]).toMatchObject({
        order: 1,
        round: 1,
        descriptionKind: 'research',
        description,
      });
      expect(graph.edges).toEqual(originalEdges);
      expect(graph.nodes).toHaveLength(2);
    }
  });

  it('не рисует отсутствующие и непрочитанные файлы', () => {
    let graph = recordResearchGraph(undefined, reading('missing.ts', 'missing'));
    graph = recordResearchGraph(graph, reading('unreadable.ts', 'unreadable'));
    graph = recordResearchGraph(graph, {
      type: 'research',
      kind: 'source',
      round: 1,
      note: 'Ссылка',
      paths: ['mentioned.ts'],
    });
    expect(graph).toEqual({ nodes: [], edges: [] });
  });

  it('сохраняет ожидающие зависимости при сериализации чата', () => {
    let graph = recordResearchGraph(
      undefined,
      file('a.ts', [{ from: 'a.ts', to: 'b.ts', reason: 'B' }]),
    );
    graph = recordResearchGraph(JSON.parse(JSON.stringify(graph)), reading('b.ts'));
    expect(graph.edges.some((edge) => edge.kind === 'dependency' && edge.target === 'b.ts')).toBe(
      true,
    );
  });
});
