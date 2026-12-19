import { describe, expect, it, vi } from 'vitest';
import { consult, consultProse, type AuthorSpec } from '../authors/types';
import { AuthorRole, loadConfig } from '../config';
import { createProvider, type CompletionRequest } from '../llm/provider';
import { Budget, BudgetExceededError } from '../system/io/budget';
import { Cache, RunArtifacts } from '../system/io/cache';
import { createInMemoryCache } from '../system/io/fsCache';
import { createInMemoryOutputSink } from '../system/io/fsOutputSink';
import { createInMemoryStorage } from '../system/io/fsStorage';
import { S } from '../system/io/json';
import { NodeMetrics } from '../system/nodeGraph/metrics';
import { openRun } from '../system/orchestration/run/context';
import { makeProject } from './fixture';

vi.mock('../system/io/logger', () => ({
  configureProgress: vi.fn(),
  phase: vi.fn(),
  step: vi.fn(),
  warn: vi.fn(),
}));

const send = vi.hoisted(() => vi.fn());
vi.mock('openai', () => ({
  default: class {
    chat = { completions: { create: send } };
  },
}));

const engineer: AuthorSpec<string, { description: string }> = {
  role: AuthorRole.Engineer,
  promptVersion: 'node.metrics.test',
  system: 'Опиши сущность.',
  shape: S.object({ description: S.string() }),
  describe: (address) => address,
  buildPrompt: (address) => address,
};
const config = () =>
  loadConfig(
    { nodeGraph: true, mode: 'full', tokenBudget: 0 },
    { maxRetries: 3, contextTokens: 0, responseFormat: 'json' },
  );
const reply = (text: string) => ({ text, model: 'fixture', finishReason: 'stop' });

describe('метрики узловой генерации', () => {
  it('отличает узлы, ответы, повторы формы и попадания в кэш между прогонами', async () => {
    const { rootDir, cleanup } = makeProject({ 'app.ts': 'export const message = 1;' });
    const ports = {
      cache: createInMemoryCache(),
      output: createInMemoryOutputSink(),
      storage: createInMemoryStorage(),
    };
    const writer = {
      role: AuthorRole.Writer,
      promptVersion: 'node.metrics.writer',
      system: 'Напиши обзор.',
      buildPrompt: (title: string) => title,
    };
    let broken = true;
    const complete = vi.fn(async (request: CompletionRequest) => {
      if (request.role === AuthorRole.Writer) return reply('Обзор');
      const invalid = request.label === 'first' && broken;
      if (invalid) broken = false;
      return {
        ...reply(invalid ? '{}' : '{"description":"Узел"}'),
        usage: { promptTokens: 11, completionTokens: 2 },
      };
    });
    try {
      async function run() {
        const ctx = await openRun(rootDir, { ...config(), provider: { complete } }, ports);
        ctx.nodeMetrics!.stage('research');
        await Promise.all(['first', 'second'].map((name) => consult(ctx.author, engineer, name)));
        ctx.nodeMetrics!.stage('overview');
        await consultProse(ctx.author, writer, 'Слой');
        const snapshot = ctx.nodeMetrics!.snapshot();
        expect(snapshot.totalTokens).toBe(ctx.budget.total);
        expect(snapshot.calls).toBe(ctx.budget.snapshot().calls);
        expect(snapshot.cacheHits).toBe(ctx.budget.snapshot().cacheHits);
        return snapshot;
      }
      const cold = await run();
      expect(cold).toMatchObject({
        requests: 4,
        calls: 4,
        llmNodes: 2,
        cachedNodes: 0,
        cacheHits: 0,
        retries: 1,
        authorRetries: 1,
        transportRetries: 0,
        reportedTokens: 39,
        stages: {
          inventory: { calls: 0 },
          research: { calls: 3, totalTokens: 39 },
          overview: { calls: 1 },
        },
        roles: {
          engineer: { promptTokens: 33, completionTokens: 6, retries: 1 },
          writer: { reportedTokens: 0 },
        },
      });
      expect(cold.estimatedTokens).toBeGreaterThan(0);
      expect(cold.estimatedTokens).toBe(cold.roles.writer.totalTokens);
      expect(cold.reportedTokens + cold.estimatedTokens).toBe(cold.totalTokens);
      const warm = await run();
      expect(warm).toMatchObject({
        requests: 0,
        calls: 0,
        llmNodes: 0,
        cachedNodes: 2,
        cacheHits: 3,
        retries: 0,
        totalTokens: 0,
        stages: { research: { cacheHits: 2 }, overview: { cacheHits: 1 } },
      });
      expect(complete).toHaveBeenCalledTimes(4);
      expect(complete.mock.calls.every((args) => args.length === 1)).toBe(true);
      const legacy = await openRun(rootDir, { ...loadConfig({ dryRun: true }) }, ports);
      expect(legacy.nodeMetrics).toBeUndefined();
      expect(legacy.budget.observer).toBeUndefined();
    } finally {
      cleanup();
    }
  });

  it('учитывает повтор HTTP после отказа от JSON и повтор автора раздельно', async () => {
    const metrics = new NodeMetrics();
    const budget = new Budget(0, metrics);
    const options = { ...config(), apiKey: 'fake' };
    const completion = (content: string) => ({
      choices: [{ message: { content }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 7, completion_tokens: 3 },
    });
    send
      .mockRejectedValueOnce(
        Object.assign(new Error('response_format not supported'), { status: 400 }),
      )
      .mockResolvedValueOnce(completion('{}'))
      .mockResolvedValueOnce(completion('{"description":"Узел"}'));
    await consult(
      {
        budget,
        config: options,
        provider: createProvider(options, budget),
        cache: new Cache(createInMemoryCache()),
        artifacts: new RunArtifacts(createInMemoryOutputSink()),
      },
      engineer,
      'address',
    );
    expect(send).toHaveBeenCalledTimes(3);
    expect(metrics.snapshot()).toMatchObject({
      requests: 3,
      calls: 2,
      llmNodes: 1,
      totalTokens: 20,
      reportedTokens: 20,
      estimatedTokens: 0,
      retries: 2,
      authorRetries: 1,
      transportRetries: 1,
    });
  });

  it('не считает вызовом отказ до отправки, отличает неудачу транспорта от ответа', async () => {
    const metrics = new NodeMetrics();
    const budget = new Budget(1, metrics);
    const request = {
      role: AuthorRole.Engineer,
      system: 's',
      user: 'u',
      shape: S.string(),
      label: 'first',
    };
    const provider = createProvider(config(), budget, {
      async complete() {
        throw new Error('Недоступно');
      },
    });
    await expect(provider.complete(request)).rejects.toThrow('Недоступно');
    const custom = createProvider(config(), budget, undefined, {
      async complete() {
        return { text: 'готово' };
      },
    });
    await custom.complete({ ...request, role: AuthorRole.Critic });
    await expect(custom.complete({ ...request, label: 'second' }, true)).rejects.toThrow(
      BudgetExceededError,
    );
    expect(metrics.snapshot()).toMatchObject({
      requests: 2,
      calls: 1,
      llmNodes: 1,
      retries: 0,
      totalTokens: 3,
      estimatedTokens: 3,
      roles: { engineer: { requests: 1, calls: 0 }, critic: { calls: 1 } },
    });
  });

  it('меряет прошедшее время этапов без суммирования параллельных вызовов', () => {
    const now = vi.spyOn(performance, 'now').mockReturnValue(100);
    try {
      const metrics = new NodeMetrics();
      now.mockReturnValue(130);
      metrics.stage('research');
      metrics.sent('engineer', 'a');
      metrics.sent('engineer', 'b');
      now.mockReturnValue(150);
      const before = metrics.snapshot();
      metrics.received('engineer', { promptTokens: 2, completionTokens: 3 }, 0);
      metrics.received('engineer', { promptTokens: 3, completionTokens: 4 }, 0);
      now.mockReturnValue(175);
      metrics.stage('summary');
      now.mockReturnValue(185);
      expect(metrics.snapshot()).toMatchObject({
        elapsedMs: 85,
        stages: {
          inventory: { elapsedMs: 30 },
          research: { elapsedMs: 45, calls: 2 },
          summary: { elapsedMs: 10 },
        },
      });
      expect(before.stages.research).toMatchObject({ elapsedMs: 20, calls: 0 });
      expect(before.roles.engineer.calls).toBe(0);
    } finally {
      now.mockRestore();
    }
  });
});
