import { describe, expect, it } from 'vitest';
import { buildCallFlow } from '../calls/fromDocs';
import type { CorpusPage, RawNode } from '../corpus/types';

/**
 * Дерево строится по документации, и проверяется именно это: связи берутся
 * из неё, подписи приходят из неё же, а сущность, которую документация не
 * описала, на граф не попадает — рисовать её нечем.
 */

function node(overrides: Partial<RawNode> & { name: string; relPath: string }): RawNode {
  return {
    kind: 'функция',
    description: `описание ${overrides.name}`,
    fromLine: 1,
    toLine: 10,
    ...overrides,
  };
}

function page(path: string, nodes: RawNode[]): CorpusPage {
  return {
    path,
    title: path,
    summary: '',
    text: '',
    brief: '',
    nodes,
    capabilities: [],
    kind: 'page',
  };
}

const relation = (name: string, relPath: string, fromLine = 1) => ({
  name,
  relPath,
  fromLine,
  toLine: fromLine,
});

describe('дерево вызовов из документации', () => {
  const pages = [
    page('packages/web-docs/src/components/AskWiki.tsx', [
      node({
        name: 'AskWiki',
        relPath: 'packages/web-docs/src/components/AskWiki.tsx',
        kind: 'компонент',
        label: 'ведёт диалог и показывает потоковый ход ответа',
        dependencies: [relation('runChat', 'packages/web-docs/src/ask/chat.ts', 301)],
      }),
    ]),
    page('packages/web-docs/src/ask/chat.ts', [
      node({
        name: 'runChat',
        relPath: 'packages/web-docs/src/ask/chat.ts',
        label: 'отправляет вопрос и передаёт события по мере ответа',
        dependencies: [relation('drain', 'packages/web-docs/src/ask/chat.ts', 147)],
      }),
      node({
        name: 'drain',
        relPath: 'packages/web-docs/src/ask/chat.ts',
        label: 'выделяет готовые события из буфера потока',
      }),
    ]),
  ];

  it('идёт от корня по связям документации', () => {
    const flow = buildCallFlow({
      pages,
      roots: [{ relPath: 'packages/web-docs/src/components/AskWiki.tsx', name: 'AskWiki' }],
    });

    expect(flow.nodes.map((item) => item.name)).toEqual(['AskWiki', 'runChat', 'drain']);
    expect(flow.edges).toHaveLength(2);
    expect(flow.roots).toEqual(['packages/web-docs/src/components/AskWiki.tsx::AskWiki']);
  });

  it('берёт подпись из документации: в карточке показывать есть что', () => {
    const flow = buildCallFlow({
      pages,
      roots: [{ relPath: 'packages/web-docs/src/ask/chat.ts', name: 'runChat' }],
    });
    const run = flow.nodes.find((item) => item.name === 'runChat');

    expect(run?.label).toBe('отправляет вопрос и передаёт события по мере ответа');
    expect(run?.rawKind).toBe('функция');
    expect(run?.relPath).toBe('packages/web-docs/src/ask/chat.ts');
  });

  it('не рисует сущность, которой нет в документации', () => {
    const only = [
      page('a.ts', [
        node({
          name: 'outer',
          relPath: 'a.ts',
          dependencies: [relation('localHelper', 'a.ts', 5)],
        }),
      ]),
    ];

    const flow = buildCallFlow({ pages: only, roots: [{ relPath: 'a.ts', name: 'outer' }] });

    expect(flow.nodes.map((item) => item.name)).toEqual(['outer']);
    expect(flow.edges).toEqual([]);
    // Неописанная связь считается, а не молчит.
    expect(flow.truncated).toBe(1);
  });

  it('разрешает одноимённую сущность по файлу из связи', () => {
    const two = [
      page('a.ts', [node({ name: 'a', relPath: 'a.ts', dependencies: [relation('run', 'b.ts')] })]),
      page('b.ts', [node({ name: 'run', relPath: 'b.ts', label: 'правильная' })]),
      page('c.ts', [node({ name: 'run', relPath: 'c.ts', label: 'чужая' })]),
    ];

    const flow = buildCallFlow({ pages: two, roots: [{ relPath: 'a.ts', name: 'a' }] });
    const target = flow.nodes.find((item) => item.name === 'run');

    expect(target?.relPath).toBe('b.ts');
  });

  it('без имени корня начинает с самой связанной сущности страницы', () => {
    const flow = buildCallFlow({
      pages,
      roots: [{ relPath: 'packages/web-docs/src/ask/chat.ts' }],
    });

    expect(flow.roots).toHaveLength(1);
    expect(flow.nodes[0]?.name).toBe('runChat');
  });

  it('не зацикливается на взаимных связях', () => {
    const cyclic = [
      page('a.ts', [node({ name: 'a', relPath: 'a.ts', dependencies: [relation('b', 'a.ts')] })]),
      page('a2.ts', [
        node({ name: 'b', relPath: 'a2.ts', dependencies: [relation('a', 'a2.ts')] }),
      ]),
    ];

    const flow = buildCallFlow({ pages: cyclic, roots: [{ relPath: 'a.ts', name: 'a' }] });

    expect(flow.nodes).toHaveLength(2);
    expect(flow.edges.length).toBeLessThanOrEqual(2);
  });

  it('помечает вид сущности так, чтобы его можно было различить на графе', () => {
    const flow = buildCallFlow({
      pages,
      roots: [{ relPath: 'packages/web-docs/src/components/AskWiki.tsx', name: 'AskWiki' }],
    });
    const ask = flow.nodes.find((item) => item.name === 'AskWiki');

    expect(ask?.kind).toBe('function');
    expect(ask?.root).toBe(true);
  });
});
