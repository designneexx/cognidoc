import { describe, expect, it } from 'vitest';
import { buildCallFlow } from '../calls/fromDocs';
import type { CorpusPage, RawNode } from '../corpus/types';
import { buildCorpusMap } from '../retrieve/map';

/**
 * Переход через границу в том виде, в каком его опубликовал core.
 *
 * Проверяется главное: RAG показывает уверенность, но не производит её.
 * Связь с низкой уверенностью не поднимается выше прямого вызова, отвергнутая
 * не появляется вовсе, а новая связь не придумывается — её нет в документации,
 * значит нет и в карте.
 */

const boundary = (value: number, status = 'supported') => ({
  from: { name: 'runChat', relPath: 'web/chat.ts', fromLine: 301, toLine: 320 },
  to: { name: 'handleChat', relPath: 'server.ts', fromLine: 88, toLine: 110 },
  match: { basis: 'route+method', detail: 'POST /api/chat' },
  callerEvidence: { relPath: 'web/chat.ts', fromLine: 305, toLine: 305 },
  handlerEvidence: { relPath: 'server.ts', fromLine: 88, toLine: 88 },
  verdict: { status, reason: '', checkedBy: 'critic' },
  confidence: { value, because: [] },
});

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

const pages = (status = 'supported', value = 0.9): CorpusPage[] => [
  page('web/chat.ts', [
    node({
      name: 'runChat',
      relPath: 'web/chat.ts',
      dependencies: [
        {
          name: 'handleChat',
          relPath: 'server.ts',
          fromLine: 88,
          toLine: 110,
          boundary: boundary(value, status),
        },
      ],
    }),
  ]),
  page('server.ts', [node({ name: 'handleChat', relPath: 'server.ts' })]),
];

describe('переход через границу в дереве вызовов', () => {
  it('ребро помечено переходом, а не обычным вызовом', () => {
    const flow = buildCallFlow({
      pages: pages(),
      roots: [{ relPath: 'web/chat.ts', name: 'runChat' }],
    });

    expect(flow.edges[0]?.kind).toBe('boundary');
    expect(flow.edges[0]?.boundary).toMatchObject({
      status: 'supported',
      detail: 'POST /api/chat',
    });
  });

  it('уверенность доносится как есть', () => {
    const flow = buildCallFlow({
      pages: pages('supported', 0.8),
      roots: [{ relPath: 'web/chat.ts', name: 'runChat' }],
    });

    expect(flow.edges[0]?.boundary?.confidence).toBe(0.8);
  });
});

describe('переход через границу в карте связей', () => {
  it('связь появляется с весом из уверенности', () => {
    const map = buildCorpusMap(pages());
    const link = map.linksOf('web/chat.ts').find((item) => item.path === 'server.ts');

    expect(link?.kind).toBe('boundary');
    expect(link?.via).toBe('POST /api/chat');
    expect(link?.weight).toBe(0.9);
  });

  it('прямой вызов всегда важнее перехода', () => {
    const strong = buildCorpusMap(pages('supported', 1.5));
    const link = strong.linksOf('web/chat.ts').find((item) => item.path === 'server.ts');

    expect(link?.weight).toBeLessThan(1);
  });

  it('слабая связь не поднимается до уровня прямого вызова', () => {
    const weak = buildCorpusMap(pages('insufficient_evidence', 0.25));
    const link = weak.linksOf('web/chat.ts').find((item) => item.path === 'server.ts');

    expect(link?.weight).toBe(0.25);
  });

  it('отвергнутый переход не связывает части', () => {
    const refuted = buildCorpusMap(pages('refuted', 0.9));
    const link = refuted.linksOf('web/chat.ts').find((item) => item.path === 'server.ts');

    expect(link).toBeUndefined();
  });
});
