import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import type { AnswerResearchGraph } from '../ask/researchGraph';
import { AnswerGraph3D } from '../components/AnswerGraph3D';
import { answerNodeLabel, answerSceneData } from '../components/answerGraphModel';
import { answerNodeDescription, answerNodeStage } from '../components/answerGraphPresentation';
import { Bubble } from '../components/AskParts';

const graph: AnswerResearchGraph = {
  nodes: [
    {
      id: 'entry.ts',
      path: 'entry.ts',
      order: 1,
      round: 1,
      stage: 'source',
      description: 'Точка входа.',
    },
    {
      id: 'handler.ts',
      path: 'handler.ts',
      order: 2,
      round: 2,
      stage: 'cache',
      description: 'Обрабатывает **запрос**.',
    },
  ],
  edges: [
    { source: 'entry.ts', target: 'handler.ts', kind: 'sequence' },
    { source: 'handler.ts', target: 'entry.ts', kind: 'dependency' },
    { source: 'handler.ts', target: 'unread.ts', kind: 'dependency' },
  ],
};

describe('3D граф конкретного ответа', () => {
  it('считает общие зависимости один раз и не суммирует порядок чтения, потребителей и непрочитанные файлы', () => {
    const ids = ['sourceCode', 'otherFunc', 'childFunction', 'deepFunc', 'caller'];
    const nodes = ids.map((id, index) => ({
      ...graph.nodes[0]!,
      id,
      path: id + '.ts',
      order: index + 1,
      codeLines: [3, 1, 2, 2, 100][index],
    }));
    const edges: AnswerResearchGraph['edges'] = [
      { source: 'sourceCode', target: 'otherFunc', kind: 'dependency' },
      { source: 'sourceCode', target: 'childFunction', kind: 'dependency' },
      { source: 'childFunction', target: 'otherFunc', kind: 'dependency' },
      { source: 'childFunction', target: 'deepFunc', kind: 'dependency' },
      { source: 'deepFunc', target: 'unread', kind: 'dependency' },
      { source: 'caller', target: 'sourceCode', kind: 'dependency' },
      { source: 'deepFunc', target: 'caller', kind: 'sequence' },
    ];
    const initial = answerSceneData({ nodes: nodes.slice(0, 2), edges });
    const result = answerSceneData(
      { nodes, edges },
      new Map([
        ['unread.ts', 1000],
        ['sourceCode.ts', 2000],
      ]),
    );
    expect(initial.nodes[0]?.lines).toBe(4);
    expect(result.nodes.map((n) => n.lines)).toEqual([8, 1, 5, 2, 108]);
    expect(result.nodes[0]!.size).toBeGreaterThan(result.nodes[2]!.size);
    expect(result.nodes[0]!.color).not.toBe(result.nodes[1]!.color);
    expect(result.nodes[4]!.color).toBe('#e34b4b');
    const label = answerNodeLabel(result.nodes[0]!);
    expect(label).toContain('Строк с зависимостями ≈ 8 · своих 3');
  });

  it('использует данные документации для старого чата и различает пустой файл и отсутствие измерений', () => {
    const old = answerSceneData(
      graph,
      new Map([
        ['entry.ts', 11],
        ['handler.ts', 2],
      ]),
    );
    expect(old.nodes.map((n) => n.lines)).toEqual([11, 13]);
    const missing = answerSceneData(graph);
    expect(answerNodeLabel(missing.nodes[0]!)).toContain('Объём кода неизвестен');
    expect(missing.nodes.every((n) => Number.isFinite(n.size))).toBe(true);
    const partial = answerSceneData(graph, new Map([['entry.ts', 11]]));
    expect(answerNodeLabel(partial.nodes[1]!)).toContain('Строк в зависимостях ≈ 11');
    const empty = answerSceneData(
      { nodes: [{ ...graph.nodes[0]!, codeLines: 0 }], edges: [] },
      new Map([['entry.ts', 11]]),
    );
    expect(answerNodeLabel(empty.nodes[0]!)).toContain('Строк с зависимостями ≈ 0 · своих 0');
  });

  it('сохраняет порядок и неподвижные позиции при добавлении файлов', () => {
    const first = answerSceneData({ nodes: [graph.nodes[0]!], edges: [] });
    const next = answerSceneData(graph);
    expect(next.nodes[0]).toEqual(first.nodes[0]);
    expect(next.nodes.map((node) => node.path)).toEqual(['entry.ts', 'handler.ts']);
    expect(next.links).toHaveLength(2);
    expect(next.links.map((link) => link.kind)).toEqual(['sequence', 'dependency']);
  });

  it('не передаёт изменяемые объекты ForceGraph в историю разговора', () => {
    const scene = answerSceneData(graph);
    scene.nodes[0]!.description = 'изменено движком';
    scene.links[0]!.source = scene.nodes[0]!;
    expect(graph.nodes[0]!.description).toBe('Точка входа.');
    expect(graph.edges[0]!.source).toBe('entry.ts');
  });

  it('выводит описание исследования в tooltip и исключает активный HTML', () => {
    const node = answerSceneData(graph).nodes[1]!;
    expect(answerNodeLabel(node)).toContain('<strong>запрос</strong>');
    expect(answerNodeLabel(node)).toContain('Сохранённый материал');
    expect(answerNodeLabel({ ...node, findings: ['Вывод модели по исходнику.'] })).toContain(
      'Вывод модели по исходнику.',
    );
    const html = answerNodeLabel({
      ...node,
      description: '<script>alert(1)</script> [x](javascript:alert(1))',
    });
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('href="javascript:');
  });

  it('сохраняет читаемый список описаний без WebGL и доступа к проектному графу', () => {
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <AnswerGraph3D graph={graph} />
      </MemoryRouter>,
    );
    expect(html).toContain('3D граф ответа');
    expect(html).toContain('Строки с зависимостями');
    expect(html).toContain('entry.ts');
    expect(html).toContain('handler.ts');
    expect(html).not.toContain('unread.ts');
    expect(html).toContain('Обрабатывает <strong>запрос</strong>');
    expect(html).not.toContain('Риск:');
  });

  it('различает порядковые номера чтения и общий раунд исследования', () => {
    const nodes = graph.nodes.map((node) => ({ ...node, round: 1 }));
    expect(answerNodeStage(nodes[0]!)).toContain('Чтение 1');
    expect(answerNodeStage(nodes[1]!)).toContain('Чтение 2');
    expect(
      nodes.map(answerNodeStage).every((label) => label.includes('раунд исследования 1')),
    ).toBe(true);
    expect(nodes.map(answerNodeStage).join(' ')).not.toContain('шаг');
    expect(answerNodeStage({ ...nodes[0]!, round: 0 })).not.toContain('раунд');
  });

  it('различает кеш метаданных, документацию и описание текущего исследования', () => {
    const node = graph.nodes[1]!;
    expect(answerNodeStage({ ...node, descriptionKind: 'metadata' })).toContain(
      'Сохранённые сведения о файле',
    );
    expect(answerNodeStage({ ...node, descriptionKind: 'analysis' })).toContain(
      'Сохранённая документация',
    );
    expect(answerNodeStage({ ...node, descriptionKind: 'research' })).toContain(
      'Вывод исследования',
    );
    expect(answerNodeStage({ ...node, descriptionKind: 'pending' })).toContain('Исходник прочитан');
  });

  it('ставит описание конкретного файла перед общими находками только для вывода исследования', () => {
    const node = {
      ...graph.nodes[0]!,
      description: 'Конкретное описание функции.',
      findings: ['Общий вывод по нескольким файлам.', 'Конкретное описание функции.'],
    };
    expect(answerNodeDescription({ ...node, descriptionKind: 'research' })).toBe(
      'Конкретное описание функции.\n\nОбщий вывод по нескольким файлам.',
    );
    for (const descriptionKind of ['metadata', 'pending', undefined] as const) {
      expect(answerNodeDescription({ ...node, descriptionKind })).toBe(
        'Общий вывод по нескольким файлам.\n\nКонкретное описание функции.',
      );
    }
  });

  it('не выдаёт старую заглушку исходника за описание и показывает реальные находки первыми', () => {
    const node = {
      ...graph.nodes[0]!,
      path: 'packages/core/src/system/io/json.ts',
      description:
        '# packages/core/src/system/io/json.ts\nНазначение: Исходник прочитан. Поведение следует из приведённого кода; подробный анализ ещё не выполнялся.',
    };
    expect(answerNodeDescription(node)).toBe('Описание по этому файлу ещё не сформировано.');
    expect(
      answerNodeDescription({ ...node, findings: ['extractJson сначала пробует обычный разбор.'] }),
    ).toBe('extractJson сначала пробует обычный разбор.');
    expect(answerNodeStage({ ...node, stage: 'cache' })).not.toContain('Сохранённая документация');
  });

  it('убирает только повторный заголовок файла и не обрезает многострочное описание README', () => {
    const body =
      'Назначение: Генератор представления проекта и сервис «Спроси Вики». Ядро разбирает исходники,\nстроит документацию и публикует её в PostgreSQL с семантическим индексом.\n\n' +
      'Подробное описание. '.repeat(100);
    const node = { ...graph.nodes[0]!, path: 'README.md', description: `# README.md\n${body}` };
    expect(answerNodeDescription(node)).toBe(body.trim());
    const label = answerNodeLabel({ ...answerSceneData(graph).nodes[0]!, ...node });
    expect(label.match(/README\.md/g)).toHaveLength(1);
    expect(label).toContain('публикует её в PostgreSQL');
    expect(label.match(/Подробное описание\./g)).toHaveLength(100);
    const html = renderToStaticMarkup(<AnswerGraph3D graph={{ nodes: [node], edges: [] }} />);
    expect(html.match(/README\.md/g)).toHaveLength(1);
    expect(html).toContain('публикует её в PostgreSQL');
  });

  it('ставит граф перед оставшимися вопросами и не показывает его для пользователя или плана', () => {
    const message = {
      role: 'assistant' as const,
      content: '',
      answerGraph: graph,
      questions: { items: [], selectedIds: [], revision: 0, accepting: true },
    };
    const render = (role: 'user' | 'assistant', showAnswerGraph = true) =>
      renderToStaticMarkup(
        <MemoryRouter>
          <Bubble
            message={{ ...message, role }}
            processOpen={false}
            onToggleProcess={() => {}}
            showAnswerGraph={showAnswerGraph}
          />
        </MemoryRouter>,
      );
    const html = render('assistant');
    expect(html.indexOf('3D граф ответа')).toBeLessThan(html.indexOf('Оставшиеся вопросы'));
    expect(render('user')).not.toContain('3D граф ответа');
    expect(render('assistant', false)).not.toContain('3D граф ответа');
  });
});
