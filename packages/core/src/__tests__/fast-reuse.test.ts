import { readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CoreSettings, LlmRequest } from '@cognidoc/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { architectFinalSpec, architectSketchSpec } from '../authors/architect';
import { curriculumSpec } from '../authors/curriculum';
import { createFsOutputSink, generate, type ConfigOverrides } from '../index';
import * as grammars from '../syntax/grammars';
import { stubFromShape } from '../system/io/json';
import { makeProject } from './fixture';

vi.mock('../system/io/logger', async (original) => ({
  ...(await original<object>()),
  output: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  phase: vi.fn(),
  step: vi.fn(),
  itemDone: vi.fn(),
}));
const cleanups: (() => void)[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function fixture() {
  const { rootDir, cleanup } = makeProject({
    'app.ts': 'export function answer() { return 41; }',
    'unknown.widget': 'some content',
  });
  cleanups.push(cleanup);
  const output = createFsOutputSink(rootDir);
  const reuse = vi.fn(output.reuseDocumentation!);
  output.reuseDocumentation = reuse;
  const publish = vi.spyOn(output, 'writeDocumentation');
  const complete = vi.fn(async ({ role, system }: LlmRequest) => {
    const spec =
      role === 'architect'
        ? system.includes('Команда вернула')
          ? architectFinalSpec
          : architectSketchSpec
        : role === 'methodologist'
          ? curriculumSpec
          : undefined;
    const text = spec
      ? JSON.stringify(stubFromShape(spec.shape, role))
      : role === 'classifier'
        ? '{"classifications":[]}'
        : role === 'engineer'
          ? '{"significance":"standalone","description":"Описание узла","questions":[]}'
          : '# Обзор';
    return { text, model: 'local', finishReason: 'stop' };
  });
  function run(overrides: ConfigOverrides = {}, settings: CoreSettings = {}) {
    return generate({
      targetDir: rootDir,
      help: false,
      ports: { output },
      overrides: { mode: 'fast', ...overrides },
      settings: {
        nodeGraph: { enabled: true },
        models: { fast: 'local' },
        responseFormat: 'json',
        maxRetries: 1,
        tokenBudget: 0,
        contextTokens: 32768,
        llm: { nodeResearchKey: 'local-v1', complete },
        ...settings,
      },
    });
  }
  return { rootDir, run, publish, reuse, complete };
}

describe('повторный fast на диске', () => {
  it('сохраняет байты и дату готового файла, сверяет порт и пропускает даже классификацию', async () => {
    const { rootDir, complete, run, reuse, publish } = fixture();
    const first = await run();
    expect(first.generation).toMatchObject({ complete: true, structuralOnly: true });
    expect(first.usage.calls).toBe(5);
    const text = readFileSync(first.documentPath, 'utf8');
    expect(text).not.toContain('local-v1');
    const mtime = statSync(first.documentPath).mtimeMs;
    const path = join(rootDir, 'app.ts');
    const date = new Date(2025, 0, 1);
    utimesSync(path, date, date);
    complete.mockClear();
    const next = await run({ concurrency: 1 });
    expect(next).toMatchObject({
      reused: true,
      generation: first.generation,
      view: first.view,
      usage: { calls: 0, totalTokens: 0 },
    });
    expect(statSync(first.documentPath).mtimeMs).toBe(mtime);
    expect(complete).not.toHaveBeenCalled();
    expect(publish).toHaveBeenCalledOnce();
    expect(reuse).toHaveBeenCalledWith(text, expect.any(Function));
    reuse.mockRejectedValueOnce(new Error('индекс'));
    await expect(run()).rejects.toThrow('индекс');
    expect(complete).not.toHaveBeenCalled();
    writeFileSync(path, 'export function answer() { return 42; }');
    utimesSync(path, date, date);
    const changed = await run();
    expect(changed.reused).toBeUndefined();
    expect(changed.generation.sourceFingerprint).not.toBe(first.generation.sourceFingerprint);
    expect(changed.usage.cacheHits).toBeGreaterThan(0);
    expect((await run()).reused).toBe(true);
  });

  it('отличает смену версии транспорта, модели, грамматики, профиля, повреждение документа и --no-cache', async () => {
    const { run, complete } = fixture();
    const first = await run();
    writeFileSync(first.documentPath, '{}');
    expect((await run()).reused).toBeUndefined();
    expect((await run({ useCache: false })).usage.calls).toBe(5);
    expect((await run({}, { models: { fast: 'other' } })).usage.calls).toBe(5);
    expect((await run({}, { llm: { nodeResearchKey: 'v2', complete } })).usage.calls).toBe(5);
    expect((await run()).reused).toBeUndefined();
    const grammar = vi.spyOn(grammars, 'grammarVersion').mockResolvedValue('different');
    expect((await run()).reused).toBeUndefined();
    grammar.mockRestore();
    expect((await run({}, { llm: { complete } })).usage.calls).toBe(5);
    expect((await run({}, { llm: { complete } })).usage.calls).toBe(5);
    await run();
    const explicit = await run({ nodeGraph: true, dryRun: true });
    expect(explicit.reused).toBeUndefined();
    expect(explicit.generation.structuralOnly).toBeUndefined();
    expect((await run()).reused).toBeUndefined();
    expect((await run({ nodeGraph: true })).reused).toBeUndefined();
  });

  it('после неполной генерации повторяет отказавшего автора и сохраняет успешные этапы', async () => {
    const { run, complete } = fixture();
    const normal = complete.getMockImplementation()!;
    complete.mockImplementationOnce(normal).mockRejectedValueOnce(new Error('недоступен'));
    const first = await run();
    expect(first.generation.complete).toBe(false);
    const next = await run();
    expect(next.reused).toBeUndefined();
    expect(next.generation.complete).toBe(true);
    expect(next.usage.cacheHits).toBeGreaterThan(0);
    expect((await run()).reused).toBe(true);
  });

  it('учитывает текущий контракт соседней галактики даже вне основного обхода', async () => {
    const { rootDir, run } = fixture();
    const settings = {
      nodeGraph: { enabled: true, projects: [{ projectId: 'peer', contracts: ['api.json'] }] },
    };
    const contract = join(rootDir, 'api.json');
    writeFileSync(contract, '{"endpoint":"/one"}');
    const first = await run({}, settings);
    expect((await run({}, settings)).reused).toBe(true);
    writeFileSync(contract, '{"endpoint":"/two"}');
    const changed = await run({}, settings);
    expect(changed.reused).toBeUndefined();
    expect(changed.generation.sourceFingerprint).not.toBe(first.generation.sourceFingerprint);
    expect((await run({}, settings)).reused).toBe(true);
  });
});
