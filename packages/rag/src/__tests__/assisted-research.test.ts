import { beforeEach, describe, expect, it, vi } from 'vitest';
import { controlledLlm, createResearchControl } from '../chat/control';
import { loadRagConfig } from '../config';
import { createMemoryResearchStore } from '../index-store/research-store';
import type { CompleteParams, Llm } from '../llm';
import type { DiscoveryParams } from '../research/discovery';
import { createExplorer } from '../research/explore';
import { createQuestionGuidance } from '../research/questions';

const mocks = vi.hoisted(() => ({ discover: vi.fn(), read: vi.fn(), list: vi.fn() }));
vi.mock('../research/discovery', () => ({ discoverResearch: mocks.discover }));
vi.mock('../research/cache', () => ({ createFileResearch: () => mocks.read }));
vi.mock('../research/files', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../research/files')>()),
  listResearchDirectory: mocks.list,
  readResearchFile: async (_root: string, path: string) => ({
    path,
    fingerprint: path,
    text: `export const ${path[0]} = 1;`,
  }),
}));
const config = loadRagConfig({ contextTokens: 32768, contextCharBudget: 60000 });

function fixture(assistedSearch = true) {
  const emit = vi.fn();
  const control = createResearchControl();
  const guidance = createQuestionGuidance(emit);
  const search = vi.fn(async () => []);
  const complete = vi.fn<(_params: CompleteParams) => Promise<string>>();
  const model: Llm = { complete, completeFull: vi.fn(), stream: vi.fn() };
  const run = () =>
    createExplorer({
      rootDir: '.',
      settings: {},
      store: createMemoryResearchStore(),
      assistedSearch,
      search,
    })({
      question: 'Как приостановить исследование?',
      config,
      llm: controlledLlm(model, control),
      control,
      guidance,
      emit,
    });
  return { complete, guidance, control, search, run };
}
const decision = (fields: Record<string, unknown>) =>
  JSON.stringify({ read: [], analyse: [], list: [], queries: [], enough: false, ...fields });
const prompts = (model: ReturnType<typeof fixture>) =>
  model.complete.mock.calls.map(([params]) => params.messages.map((m) => m.content).join('\n'));
beforeEach(() => {
  vi.resetAllMocks();
  mocks.list.mockResolvedValue(['a.ts', 'b.ts']);
  mocks.read.mockImplementation(async (path: string) => ({
    path,
    text: `export const ${path[0]} = 1;`,
    fingerprint: path,
    page: { relPath: path, purpose: 'Исходник', nodes: [] },
    level: 'source',
    dependencies: {},
    reused: false,
  }));
  mocks.discover.mockImplementation(async (params: DiscoveryParams) => {
    params.onUsage({ calls: 2, chars: 73 });
    return { paths: ['hint.ts'], queries: ['Pause  execution'], limited: false };
  });
});

describe('assisted discovery in adaptive research', () => {
  it('selects once across rounds and question resolution, counts usage, and reads only the planner selection', async () => {
    const f = fixture();
    f.complete
      .mockImplementationOnce(async () => {
        expect(mocks.read).not.toHaveBeenCalled();
        return decision({ questions: ['Управление', 'Возобновление'], read: ['a.ts'] });
      })
      .mockResolvedValueOnce(
        decision({
          read: ['b.ts'],
          queries: [' pause execution '],
          resolvedQuestions: [{ id: 'q1', sources: ['a.ts'] }],
        }),
      )
      .mockResolvedValueOnce(decision({ enough: true }));
    const result = await f.run();
    expect(mocks.discover).toHaveBeenCalledOnce();
    expect(prompts(f)[0]).toContain('hint.ts');
    expect(mocks.read.mock.calls.map(([path]) => path)).toEqual(['a.ts', 'b.ts']);
    expect(result.paths).toEqual(['a.ts', 'b.ts']);
    expect(f.search).not.toHaveBeenCalled();
    expect(result.calls).toBe(5);
    const planningChars = f.complete.mock.calls.reduce(
      (sum, [params]) =>
        sum + params.messages.reduce((size, message) => size + message.content.length, 0),
      0,
    );
    expect(result.chars).toBe(planningChars + 73);
  });

  it('reruns for explicit focus and discards the selection completed for the old focus', async () => {
    const f = fixture();
    f.guidance.initialize(['Первая тема', 'Вторая тема'], 'Вопрос');
    mocks.discover
      .mockImplementationOnce(async (params: DiscoveryParams) => {
        params.onUsage({ calls: 1, chars: 30 });
        f.guidance.focus(['q2'], 'Только возобновление');
        return { paths: ['stale-only.ts'], queries: ['old query'], limited: false };
      })
      .mockImplementationOnce(async (params: DiscoveryParams) => {
        params.onUsage({ calls: 1, chars: 40 });
        return { paths: ['current-only.ts'], queries: [], limited: false };
      });
    f.complete
      .mockResolvedValueOnce(decision({ read: ['a.ts'] }))
      .mockResolvedValueOnce(decision({ enough: true }));
    const result = await f.run();
    expect(mocks.discover).toHaveBeenCalledTimes(2);
    expect(mocks.discover.mock.calls[1]![0].question).toContain('Только возобновление');
    expect(prompts(f)[0]).toContain('current-only.ts');
    expect(prompts(f).join('\n')).not.toContain('stale-only.ts');
    expect(result.calls).toBe(4);
    expect(result.paths).toEqual(['a.ts']);
  });

  it('bounds catalog selection to three different focuses in one research run', async () => {
    const f = fixture();
    let changed = 0;
    mocks.discover.mockImplementation(async (params: DiscoveryParams) => {
      params.onUsage({ calls: 1, chars: 20 });
      f.guidance.focus([], `Уточнение ${++changed}`);
      return { paths: ['stale-only.ts'], queries: [], limited: false };
    });
    f.complete
      .mockResolvedValueOnce(decision({ read: ['a.ts'] }))
      .mockResolvedValueOnce(decision({ enough: true }));
    const result = await f.run();
    expect(mocks.discover).toHaveBeenCalledTimes(3);
    expect(prompts(f)[0]).toContain('Уточнение 3');
    expect(prompts(f).join('\n')).not.toContain('stale-only.ts');
    expect(result.calls).toBe(5);
  });

  it('does not add discovery calls when assisted search is disabled', async () => {
    const f = fixture(false);
    f.complete
      .mockResolvedValueOnce(decision({ read: ['a.ts'] }))
      .mockResolvedValueOnce(decision({ enough: true }));
    expect((await f.run()).calls).toBe(2);
    expect(mocks.discover).not.toHaveBeenCalled();
  });

  it('does not plan or read after cancellation during discovery', async () => {
    const f = fixture();
    mocks.discover.mockImplementationOnce(async () => {
      f.control.stop();
      return { paths: ['a.ts'], queries: [], limited: false };
    });
    await expect(f.run()).rejects.toThrow('Исследование остановлено');
    expect(f.complete).not.toHaveBeenCalled();
    expect(mocks.read).not.toHaveBeenCalled();
  });
});
