import { contextInputTokens, estimateContextMessagesTokens } from '@cognidoc/contracts';
import { describe, expect, it, vi } from 'vitest';
import { createResearchControl } from '../chat/control';
import { loadRagConfig } from '../config';
import type { RawPage } from '../corpus/types';
import type { CompleteParams, Llm } from '../llm';
import { discoverResearch } from '../research/discovery';

const catalog: RawPage[] = [
  {
    relPath: 'src/run/control.ts',
    nodes: [
      {
        name: 'pauseExecution',
        kind: 'function',
        description: '',
        relPath: 'src/run/control.ts',
        fromLine: 1,
        toLine: 4,
      },
    ],
  },
  { relPath: 'src/data/store.ts', purpose: 'Saves snapshots and fingerprints' },
  { relPath: 'src/view/layout.ts', purpose: 'Displays navigation' },
];
const config = loadRagConfig({ contextTokens: 32768, contextCharBudget: 60000 });
function fixture(
  reply = '{"paths":["src/run/control.ts"],"queries":["pause execution","resume run"]}',
) {
  const complete = vi.fn<(request: CompleteParams) => Promise<string>>(async () => reply);
  const llm: Llm = { complete, completeFull: vi.fn(), stream: vi.fn() };
  return {
    question: 'Как временно приостановить работу и затем продолжить?',
    catalog,
    llm,
    config,
    control: createResearchControl(),
    emit: vi.fn(),
    onUsage: vi.fn(),
  };
}

describe('discovery without embeddings', () => {
  it('finds a code-language route from a Russian question without description or lexical overlap', async () => {
    const params = fixture();
    const search = vi.fn(async () => ['src/run/control.ts', 'invented.ts']);
    const found = await discoverResearch({ ...params, search });
    expect(found.paths[0]).toBe('src/run/control.ts');
    expect(found.paths).not.toContain('invented.ts');
    expect(new Set(found.paths).size).toBe(found.paths.length);
    expect(search.mock.calls).toHaveLength(2);
    const messages = vi.mocked(params.llm.complete).mock.calls[0]![0].messages;
    expect(messages.map((message) => message.content).join('\n')).toContain('pauseExecution');
    expect(estimateContextMessagesTokens(messages)).toBeLessThanOrEqual(contextInputTokens(32768));
    expect(params.onUsage).toHaveBeenCalledWith({
      calls: 1,
      chars: messages.reduce((sum, message) => sum + message.content.length, 0),
    });
  });

  it('does not call the model for a named exact source path', async () => {
    const params = fixture();
    const found = await discoverResearch({ ...params, question: 'Что делает src/run/control.ts?' });
    expect(found.paths[0]).toBe('src/run/control.ts');
    expect(params.llm.complete).not.toHaveBeenCalled();
  });

  it('does not mistake a path prefix for an explicit matching file', async () => {
    const params = fixture();
    await discoverResearch({ ...params, question: 'Что делает other/src/run/control.tsx?' });
    expect(params.llm.complete).toHaveBeenCalledOnce();
  });

  it('keeps deterministic results on invalid JSON and never accepts invented or private paths', async () => {
    const params = fixture('invalid');
    const found = await discoverResearch({
      ...params,
      question: 'snapshots fingerprints',
      catalog: [...catalog, { relPath: '.env', purpose: 'snapshots' }],
    });
    expect(found.paths).toContain('src/data/store.ts');
    expect(found.paths).not.toContain('.env');
    expect(found.limited).toBe(true);
    vi.mocked(params.llm.complete).mockResolvedValue(
      '{"paths":["../secret.ts","missing.ts"],"queries":[]}',
    );
    expect((await discoverResearch(params)).paths).toEqual([]);
  });

  it('does not swallow cancellation or continue searching after it', async () => {
    const params = fixture();
    vi.mocked(params.llm.complete).mockImplementation(async () => {
      params.control.stop();
      throw params.control.signal.reason;
    });
    const search = vi.fn();
    await expect(discoverResearch({ ...params, search })).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(search).not.toHaveBeenCalled();
  });

  it('visits later catalog batches within a bounded window instead of cutting off the tail', async () => {
    const pages = Array.from({ length: 120 }, (_, index) => ({
      relPath: `src/unit-${index}.ts`,
      purpose: 'Catalog entry '.repeat(30),
    }));
    const params = fixture();
    vi.mocked(params.llm.complete).mockImplementation(async ({ messages }) => {
      expect(estimateContextMessagesTokens(messages)).toBeLessThanOrEqual(
        contextInputTokens(32768),
      );
      const text = messages.at(-1)!.content;
      return JSON.stringify({
        paths: text.includes('src/unit-119.ts') ? ['src/unit-119.ts'] : [],
        queries: [],
      });
    });
    const found = await discoverResearch({ ...params, catalog: pages });
    expect(vi.mocked(params.llm.complete).mock.calls.length).toBeGreaterThan(1);
    expect(vi.mocked(params.llm.complete).mock.calls.length).toBeLessThanOrEqual(6);
    expect(found.paths).toContain('src/unit-119.ts');
    expect(found.limited).toBe(false);
  });
});
