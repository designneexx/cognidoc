import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  contextInputTokens,
  estimateContextMessagesTokens,
  type AtomicNode,
  type CustomLlmRequest,
  type DeepNodeEvent,
  type NodeGraph,
} from '@cognidoc/contracts';
import { describe, expect, it, vi, afterEach } from 'vitest';
import { buildDependencyGraph } from '../system/graph/importGraph';
import { buildDeepNodePlan } from '../system/nodeGraph/deepPlan';
import { buildNodeStructure, createNodeSyntaxIndex } from '../system/nodeGraph/structure';
import { prepareDeepNodeResearch } from '../system/orchestration/deepNode';
import { readSelection } from '../system/orchestration/selected';
import { makeProject } from './fixture';

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanup.splice(0)) fn();
});
function graphOf(ids: string[], arcs: string[]): NodeGraph {
  const nodes: AtomicNode[] = ids.map((id) => ({
    id,
    projectId: 'p',
    name: id,
    relPath: id + '.ts',
    kind: 'функция',
    hash: id,
    fromLine: 1,
    toLine: 1,
    incomplete: false,
    declaration: id,
  }));
  return {
    version: 1,
    projectId: 'p',
    nodes,
    explicit: arcs.map((pair) => {
      const [from, to] = pair.split(' ');
      return { from: from!, to, kind: 'calls', status: 'resolved', reference: to!, line: 1 };
    }),
    hypotheses: [],
    limitations: [],
    documentation: [],
  };
}

describe('граф глубокого разбора', () => {
  it('находит типы полей объявления и отделяет подтверждённые связи от гипотез', () => {
    const graph = graphOf(
      ['jsModule', 'TreeFacts', 'bindings', 'Binding', 'event', 'guess'],
      ['jsModule TreeFacts', 'TreeFacts bindings', 'bindings Binding'],
    );
    graph.nodes[1]!.kind = 'тип';
    Object.assign(graph.nodes[2]!, { kind: 'свойство', parentId: 'TreeFacts' });
    graph.explicit[1]!.kind = 'contains';
    graph.explicit[2]!.kind = 'uses';
    for (const to of ['event', 'guess'])
      graph.hypotheses.push({
        id: to,
        from: 'Binding',
        to,
        type: 'event',
        status: to === 'event' ? 'supported' : 'unverified',
        evidence: [],
        reasons: [],
        confidence: 0.9,
        detail: '',
      });
    const plan = buildDeepNodePlan(graph, 'jsModule', 'v2');
    expect(plan.nodes.map((n) => n.id)).toEqual(['TreeFacts', 'Binding', 'event']);
    expect(plan.links).toContainEqual({ from: 'TreeFacts', to: 'Binding', kind: 'field' });
  });

  it('проходит ромб, длинный цикл и всех потребителей даже через встречное ребро', () => {
    const graph = graphOf('r a b c d e f x y z w'.split(' '), [
      'r b',
      'r a',
      'r b',
      'b c',
      'a c',
      'c d',
      'd e',
      'e f',
      'f d',
      'b r',
      'x b',
      'y x',
      'z r',
      'w z',
      'x x',
    ]);
    const plan = buildDeepNodePlan(graph, 'r', 'v1');
    expect(plan.nodes.map((n) => [n.id, n.role, n.depth])).toEqual([
      ['b', 'direct', 1],
      ['a', 'direct', 1],
      ['c', 'indirect', 2],
      ['d', 'indirect', 3],
      ['e', 'indirect', 4],
      ['f', 'indirect', 5],
      ['z', 'consumer', 1],
      ['x', 'consumer', 2],
      ['w', 'consumer', 2],
      ['y', 'consumer', 3],
    ]);
    expect(plan.links.filter((e) => e.from === 'r')).toHaveLength(2);
    expect(plan.links).toContainEqual({ from: 'x', to: 'b', kind: 'calls' });
    expect(plan.links).toContainEqual({ from: 'y', to: 'x', kind: 'calls' });
    expect(plan.links.some((e) => e.from === e.to)).toBe(false);
  });
  it('не принимает вложенность, посторонние проекты, файлы и неоднозначные или исключённые цели за рабочие ссылки', () => {
    const graph = graphOf(
      ['r', 'field', 'foreign', 'remote', 'skip', 'file', 'maybe', 'used'],
      ['r field', 'r foreign', 'r remote', 'r skip', 'file r', 'r maybe', 'r used'],
    );
    graph.explicit[0]!.kind = 'contains';
    graph.nodes[2]!.projectId = 'else';
    graph.nodes[3]!.external = true;
    graph.nodes[4]!.role = 'excluded';
    graph.nodes[5]!.kind = 'файл';
    graph.explicit[5]!.status = 'ambiguous';
    graph.documentation.push({
      id: 'used',
      sources: ['used'],
      significance: 'context',
      description: 'Работает',
      source: 'model',
      questions: [],
    });
    const result = buildDeepNodePlan(graph, 'r', 'v2');
    expect(result.nodes).toMatchObject([{ id: 'used', description: 'Работает' }]);
    for (const id of ['missing', 'foreign', 'remote', 'skip', 'file'])
      expect(() => buildDeepNodePlan(graph, id, 'v2')).toThrow();
  });
});

async function fixture(large = false, chains = false) {
  const files = {
    'main.ts': [
      "import { add } from './add';",
      "import { more } from './more';",
      'export function cost(n:number):number { return add(n) + more(n); }',
      'export function caller() { return cost(13); /* ONLY_CALLER */ }',
      'export function other() { return 9; /* NO_OTHER */ }',
      ...(chains ? ['export function entry() { return caller(); }'] : []),
    ].join('\r\n'),
    'add.ts':
      'export function add(n:number){\n' +
      (large ? '  n += 1; //abcdefghij\n'.repeat(2600) : '') +
      (chains
        ? 'return base(n);\r\n}\r\nfunction base(n:number){return n+7;}'
        : 'return n + 7; /* LAST_ADD */ }'),
    'more.ts': 'export function more(n:number){ return n - 1; /* ONLY_MORE */ }',
  };
  const project = makeProject(files);
  cleanup.push(project.cleanup);
  const { rootDir } = project;
  const { being, store } = await readSelection({ rootDir, paths: Object.keys(files) });
  const syntax = createNodeSyntaxIndex();
  const { nodes, explicit } = buildNodeStructure(
    { being, store, syntax },
    buildDependencyGraph(being, store, syntax),
    'shop',
  );
  const graph = { ...graphOf([], []), projectId: 'shop', nodes, explicit };
  const root = nodes.find((n) => n.name === 'cost')!;
  const plan = buildDeepNodePlan(graph, root.id, 'v1');
  const controller = new AbortController();
  const progress: DeepNodeEvent[] = [];
  const complete = vi.fn(async (r: CustomLlmRequest) => {
    const refs = [...r.text.matchAll(/^\[N\d+:\d+\]/gm)].map((m) => m[0]);
    const byNode = [...new Map(refs.map((r) => [r.split(':')[0], r])).values()].join(' ');
    const topic = r.text.match(/Глава «([^»]+)»/)?.[1];
    const text =
      r.role === 'critic'
        ? JSON.stringify({ approved: [1], feedback: '' })
        : r.role === 'writer'
          ? topic + ' — цена учитывает надбавку. ' + byNode
          : 'Наблюдение по «return n + 7»';
    return { text, usage: { promptTokens: 20, completionTokens: 5 } };
  });
  const options = {
    rootDir,
    graph,
    plan,
    signal: controller.signal,
    selected: plan.nodes.map((n) => n.id),
    settings: {
      models: { fast: 'local' },
      contextTokens: 32768,
      responseFormat: 'json' as const,
      customLlm: { complete },
    },
    progress: (e: DeepNodeEvent) => progress.push(e),
  };
  return {
    options,
    controller,
    progress,
    complete,
    id: (name: string) => nodes.find((n) => n.name === name)!.id,
  };
}

describe('глубокое исследование выбранных объявлений', () => {
  it('проверяет оба пути, инвариант из потребителя и строки CRLF. Ошибку исправляет только в своей главе', async () => {
    const { options, complete, progress } = await fixture(false, true);
    let revision = 0;
    const calls: string[] = [];
    const answer = await (
      await prepareDeepNodeResearch({
        ...options,
        settings: {
          ...options.settings,
          maxRetries: 3,
          customLlm: {
            complete: async (r: CustomLlmRequest) => {
              calls.push(r.role ?? '');
              const invariant = r.text.includes('Глава «Контрактные обязательства»');
              if (invariant && r.role === 'writer') {
                revision++;
                if (revision === 1) return { text: 'Локальный тезис. [N0:3] [N66:451]' };
                const tag = r.text.match(/^(\[N\d+:4\]) export function caller/m)![1];
                return {
                  text:
                    (revision === 2
                      ? 'Без доказательств.'
                      : 'caller возвращает cost без преобразования, поэтому изменение типа результата изменит и контракт caller.') +
                    ' [N0:3] ' +
                    tag,
                };
              }
              if (invariant && r.role === 'critic' && revision === 2)
                return { text: JSON.stringify({ approved: [], feedback: 'Уточни последствия.' }) };
              return complete(r);
            },
          },
        },
      })
    ).run();
    expect(answer.partial).toBe(false);
    expect(answer.markdown).toContain('cost → add → base');
    expect(answer.markdown).toContain('entry → caller → cost');
    expect(answer.markdown).toContain('контракт caller. (cost, main.ts:3) (caller, main.ts:4)');
    expect(answer.markdown).not.toMatch(/Без доказательств|Локальный тезис|N66/);
    expect(complete.mock.calls.find(([r]) => r.role === 'writer')![0].text).toMatch(
      /N0 cost → calls N\d+@3/,
    );
    expect(calls.filter((r) => r === 'writer')).toHaveLength(7);
    expect(calls.filter((r) => r === 'resolver')).toHaveLength(1);
    const last = progress.at(-1)!;
    expect(last.type === 'stage' && last.step === last.total - 1).toBe(true);
  });
  it('не засчитывает одинаковый пересказ и звенья разных ветвей как успешный разбор', async () => {
    const { options, complete } = await fixture(false, true);
    const answer = await (
      await prepareDeepNodeResearch({
        ...options,
        settings: {
          ...options.settings,
          customLlm: {
            complete: async (r: CustomLlmRequest) => {
              if (r.role !== 'writer') return complete(r);
              const refs = r.text.match(/^\[N\d+:\d+\]/gm) ?? [];
              return {
                text:
                  'Повтор. ' +
                  (r.text.includes('Глава «Транзитивный контекст»')
                    ? '[N0:3] ' +
                      r.text.match(/^(\[N\d+:1\]) export function more/m)![1] +
                      ' ' +
                      r.text.match(/^(\[N\d+:4\]) function base/m)![1]
                    : refs.join(' ')),
              };
            },
          },
        },
      })
    ).run();
    expect(answer.partial).toBe(true);
    expect(answer.markdown.match(/Повтор\./g)).toHaveLength(1);
    expect(answer.markdown.split('### Основные пути')[0]).toContain('> Недостаточно');
    expect(answer.markdown).toContain('Часть глав не прошла проверку');
  });
  it('сохраняет соседние главы при исчерпании попыток разбора ответа критика', async () => {
    const { options, complete } = await fixture();
    let attempts = 0;
    const task = await prepareDeepNodeResearch({
      ...options,
      settings: {
        ...options.settings,
        maxRetries: 2,
        customLlm: {
          complete: async (r: CustomLlmRequest) => {
            if (r.role === 'critic' && r.text.includes('Глава «Обратный контекст»')) {
              attempts++;
              return { text: 'неверный формат' };
            }
            return complete(r);
          },
        },
      },
    });
    const result = await task.run();
    expect(attempts).toBe(2);
    expect(result.partial).toBe(true);
    expect(result.markdown).toMatch(/## Обратный контекст\s+> Недостаточно/);
    expect(result.markdown).toContain('Контрактные обязательства — цена');
  });
  it('сохраняет общий лимит токенов между чтением и подготовкой итоговой статьи', async () => {
    const { options, complete } = await fixture();
    const prepared = await prepareDeepNodeResearch({
      ...options,
      settings: { ...options.settings, tokenBudget: 25 },
    });
    await expect(prepared.run()).rejects.toThrow(/Бюджет исчерпан/);
    expect(complete).toHaveBeenCalledTimes(1);
  });

  it('не исследует отключённых соседей, не захватывает другой код файла и сверяет кэш по выбору и исходникам', async () => {
    const { options, id, progress, complete } = await fixture();
    const selected = [id('add')];
    const focus = await prepareDeepNodeResearch({ ...options, selected });
    const all = await prepareDeepNodeResearch(options);
    const reversed = await prepareDeepNodeResearch({
      ...options,
      selected: [...options.selected].reverse(),
    });
    expect(focus.fingerprint).not.toBe(all.fingerprint);
    expect(all.fingerprint).toBe(reversed.fingerprint);
    expect(complete).not.toHaveBeenCalled();
    const result = await focus.run();
    expect(result.stopped).toBe(false);
    expect(result.tokens).toBe(12 * 25);
    expect(result.partial).toBe(false);
    expect(result.markdown).toContain('(cost, main.ts:3)');
    expect(result.markdown).toContain('(add, add.ts:2)');
    expect(result.markdown).toContain('В выборе нет пути от потребителя');
    expect(progress.at(-1)).toMatchObject({ stage: 'critic', tokens: 275, step: 14, total: 15 });
    for (const [r] of complete.mock.calls) {
      if (r.role === 'writer' || r.role === 'critic') expect(r.text).toContain('LAST_ADD');
      expect(r.text).not.toMatch(/ONLY_MORE|ONLY_CALLER|NO_OTHER/);
    }
    writeFileSync(join(options.rootDir, 'more.ts'), '');
    expect(await focus.current()).toBe(true);
    expect(await all.current()).toBe(false);
    writeFileSync(join(options.rootDir, 'add.ts'), '');
    expect(await focus.current()).toBe(false);
  }, 30000);
  it('отклоняет подмену идентификатора и дубли до вызова модели', async () => {
    const { options, id, complete } = await fixture();
    for (const selected of [[id('other')], [id('cost')], ['missing'], [id('more'), id('more')]])
      await expect(prepareDeepNodeResearch({ ...options, selected })).rejects.toThrow(/плану/);
    expect(complete).not.toHaveBeenCalled();
  });
  it('передаёт все части длинного объявления, ссылки на последние строки и наблюдения без переполнения 32K', async () => {
    const { options, complete, progress } = await fixture(true);
    const outcome = await (await prepareDeepNodeResearch(options)).run();
    const requests = complete.mock.calls.map(([r]) => r);
    const review = requests.find((r) => r.role === 'critic')!;
    const entries = requests.slice(
      0,
      requests.findIndex((r) => r.role === 'epistemologist'),
    );
    expect(entries.filter((r) => r.role === 'resolver').length).toBeGreaterThan(5);
    expect(requests.filter((r) => r.role === 'synthesist')).toHaveLength(5);
    expect(requests.filter((r) => r.role === 'writer')).toHaveLength(5);
    expect(outcome.partial).toBe(false);
    const packed = entries.map((r) => r.text).join('\n');
    expect(packed.match(/abcdefghij/g)).toHaveLength(2600);
    expect(packed).toContain('ONLY_CALLER');
    expect(packed).toContain('ONLY_MORE');
    expect(review.text).toContain('LAST_ADD');
    expect(review.text).toContain('Наблюдение');
    for (const r of requests)
      expect(estimateContextMessagesTokens(r.messages)).toBeLessThanOrEqual(
        contextInputTokens(32768),
      );
    expect(outcome.tokens).toBe(requests.length * 25);
    expect(progress.at(-1)).toMatchObject({
      stage: 'critic',
      step: requests.length + 2,
      total: requests.length + 3,
    });
  }, 30000);
  it('после остановки не вызывает следующих авторов и отдаёт только полученные наблюдения', async () => {
    const { options, complete, controller } = await fixture(true);
    const prepared = await prepareDeepNodeResearch({
      ...options,
      settings: { ...options.settings, concurrency: 1 },
      progress: (e) => {
        if (e.type === 'stage' && e.stage === 'read' && e.step === 4) controller.abort();
      },
    });
    const result = await prepared.run();
    expect(result).toMatchObject({ stopped: true, tokens: 25 });
    expect(result.markdown).toContain('Наблюдение');
    expect(result.markdown).not.toContain('Часть 2');
    expect(complete).toHaveBeenCalledTimes(1);
  });
});
