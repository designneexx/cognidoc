import { describe, expect, it } from 'vitest';
import { resolveCallRoots } from '../calls/roots';
import type { CorpusPage, RawNode } from '../corpus/types';

/**
 * Выбор корня трассы.
 *
 * Проверяется главное: когда в документации есть переход через границу,
 * корнем становится верх цепочки, а не сам вызывающий. Трасса от `runChat`
 * начинается в середине и кнопки в ней нет — именно это и было дефектом.
 */

function node(overrides: Partial<RawNode> & { name: string; relPath: string }): RawNode {
  return { kind: 'функция', description: '', fromLine: 1, toLine: 10, ...overrides };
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

const boundary = {
  from: { name: 'runChat', relPath: 'web/chat.ts', fromLine: 1, toLine: 10 },
  to: { name: 'startServer', relPath: 'rag/server.ts', fromLine: 1, toLine: 10 },
  match: { basis: 'route+method', detail: 'POST /api/chat' },
  callerEvidence: { relPath: 'web/chat.ts', fromLine: 5, toLine: 6 },
  handlerEvidence: { relPath: 'rag/server.ts', fromLine: 5, toLine: 6 },
  verdict: { status: 'supported', reason: '', checkedBy: 'critic' },
  confidence: { value: 0.9, because: [] },
};

const relation = (name: string, relPath: string, withBoundary = false) => ({
  name,
  relPath,
  fromLine: 1,
  toLine: 1,
  ...(withBoundary ? { boundary } : {}),
});

describe('корень трассы', () => {
  const pages = [
    page('web/AskWiki.tsx', [
      node({
        name: 'AskWiki',
        relPath: 'web/AskWiki.tsx',
        dependencies: [relation('runChat', 'web/chat.ts')],
      }),
    ]),
    page('web/chat.ts', [
      node({
        name: 'runChat',
        relPath: 'web/chat.ts',
        dependencies: [relation('startServer', 'rag/server.ts', true)],
      }),
    ]),
    page('rag/server.ts', [node({ name: 'startServer', relPath: 'rag/server.ts' })]),
  ];

  it('начинает с верхнего звена цепочки, а не с того, кто шлёт запрос', () => {
    const roots = resolveCallRoots('что выполняется при нажатии на кнопку', pages);

    expect(roots).toHaveLength(1);
    expect(roots[0]).toMatchObject({ relPath: 'web/AskWiki.tsx', name: 'AskWiki' });
  });

  it('без перехода работает прежнее правило по словам', () => {
    const plain = [
      page('web/chat.ts', [
        node({
          name: 'runChat',
          relPath: 'web/chat.ts',
          dependencies: [relation('drain', 'web/chat.ts')],
        }),
        node({ name: 'drain', relPath: 'web/chat.ts' }),
      ]),
    ];

    const roots = resolveCallRoots('чем сливаются события потока', plain);

    expect(roots[0]?.relPath).toBe('web/chat.ts');
    expect(roots[0]?.name).toBe('runChat');
  });

  it('не зацикливается на взаимных ссылках', () => {
    const cyclic = [
      page('a.ts', [node({ name: 'a', relPath: 'a.ts', dependencies: [relation('b', 'b.ts')] })]),
      page('b.ts', [
        node({
          name: 'b',
          relPath: 'b.ts',
          dependencies: [relation('a', 'a.ts'), relation('srv', 's.ts', true)],
        }),
      ]),
      page('s.ts', [node({ name: 'srv', relPath: 's.ts' })]),
    ];

    const roots = resolveCallRoots('порядок вызовов', cyclic);

    expect(roots).toHaveLength(1);
  });
});
