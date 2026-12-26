import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createResearchControl, controlledLlm } from '../chat/control';
import type { ChatEvent } from '../chat/events';
import { loadRagConfig } from '../config';
import { createMemoryResearchStore } from '../index-store/research-store';
import type { CompleteParams, Llm } from '../llm';
import { createExplorer } from '../research/explore';

const core = vi.hoisted(() => ({ inspect: vi.fn(), analyse: vi.fn() }));
vi.mock('@cognidoc/core', () => ({
  inspectSelectedFiles: core.inspect,
  analyseSelectedFiles: core.analyse,
}));
type Selection = { rootDir: string; paths: string[]; contextPaths?: string[] };
const roots: string[] = [];
const config = loadRagConfig({ models: { router: 'test', answer: 'test', heavy: 'test' } });
beforeEach(() => {
  vi.clearAllMocks();
  core.inspect.mockImplementation(async ({ rootDir, paths, contextPaths = [] }: Selection) => ({
    configFingerprint: 'config',
    rulesVersion: 'rules',
    fingerprints: Object.fromEntries(
      await Promise.all(
        [...paths, ...contextPaths].map(async (path) => [
          path,
          createHash('sha256')
            .update(await readFile(join(rootDir, path), 'utf8'))
            .digest('hex'),
        ]),
      ),
    ),
  }));
  core.analyse.mockImplementation(async (selection: Selection) => ({
    ...(await core.inspect(selection)),
    complete: true,
    failures: [],
    usage: {},
    pages: Object.fromEntries(
      selection.paths.map((path) => [
        path,
        { relPath: path, purpose: 'Готовый разбор', nodes: [] },
      ]),
    ),
  }));
});
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture() {
  const rootDir = await mkdtemp(join(tmpdir(), 'research-loop-'));
  roots.push(rootDir);
  const files = {
    'cli.ts': 'export const cli = true;',
    'config.ts': 'export const config = 1;',
    'helper.ts': 'export const helper = 2;',
  };
  await Promise.all(
    Object.entries(files).map(([path, text]) => writeFile(join(rootDir, path), text)),
  );
  const store = createMemoryResearchStore();
  const search = vi.fn(async () => ['helper.ts']);
  const run = async (steps: Record<string, unknown>[], runConfig = config) => {
    const events: ChatEvent[] = [];
    const prompts: string[] = [];
    const control = createResearchControl();
    const llm: Llm = {
      complete: vi.fn(async (params: CompleteParams) => {
        prompts.push(params.messages.map((message) => message.content).join('\n'));
        const step = steps.shift();
        if (!step) throw new Error('Unexpected extra planning round');
        return JSON.stringify(step);
      }),
      completeFull: vi.fn(),
      stream: vi.fn(),
    };
    const result = await createExplorer({ rootDir, store, settings: {}, search })({
      question: 'Можно ли запустить CLI для другого проекта?',
      llm: controlledLlm(llm, control),
      config: runConfig,
      control,
      emit: (event) => events.push(event),
    });
    return { result, events, prompts, llm };
  };
  return { rootDir, store, search, run };
}

it('читает файл из list ровно один раз, если модель перепутала его с каталогом', async () => {
  const { run } = await fixture();
  const { result, events } = await run([
    { list: ['cli.ts'], enough: false },
    { list: ['cli.ts'], read: ['cli.ts'], enough: false },
  ]);
  expect(result.paths).toEqual(['cli.ts']);
  expect(events.filter((event) => event.type === 'reading')).toHaveLength(1);
  expect(result.limitation).not.toContain('ENOTDIR');
  expect(core.analyse).not.toHaveBeenCalled();
});

it('does not reanalyse the same file when the implicit context grows or the model repeats analyse', async () => {
  const f = await fixture();
  const run = await f.run([
    { read: ['config.ts'], analyse: ['cli.ts'] },
    { read: ['helper.ts'], analyse: ['cli.ts'] },
    { analyse: ['cli.ts'], contexts: { 'cli.ts': ['helper.ts'] } },
  ]);
  expect(core.analyse).toHaveBeenCalledTimes(1);
  expect(
    run.events.filter((event) => event.type === 'reading' && event.path === 'cli.ts'),
  ).toHaveLength(1);
  expect(run.result.rounds).toBe(3);
  expect(run.result.limitation).toBeDefined();
});

it('does not restart a partial analysis or report the same source again when the implicit context grows', async () => {
  const f = await fixture();
  core.analyse.mockImplementationOnce(async (selection: Selection) => ({
    ...(await core.inspect(selection)),
    complete: false,
    failures: ['context-limited: anatomy-roles'],
    pages: { 'cli.ts': { relPath: 'cli.ts', purpose: 'Недостаточный материал' } },
  }));
  const run = await f.run([
    { read: ['cli.ts', 'config.ts'], analyse: ['cli.ts'] },
    { read: ['helper.ts'], analyse: ['./cli.ts'] },
    { inspect: [{ path: 'cli.ts', fromLine: 1, toLine: 1 }], analyse: ['cli.ts'] },
    { enough: true },
  ]);
  expect(core.analyse).toHaveBeenCalledTimes(1);
  expect(
    run.events.filter((event) => event.type === 'reading' && event.path === 'cli.ts'),
  ).toHaveLength(1);
  expect(run.prompts[1]).toContain('ограничен окном');
  expect(run.prompts[3]).toContain('ВЫБРАННЫЙ ФРАГМЕНТ cli.ts:1–1');
  expect(run.result.source.pages[0]?.text).not.toContain('Недостаточный материал');
});

it('does not fill the 32K analysis window with large unrelated implicit neighbours', async () => {
  const f = await fixture();
  await writeFile(
    join(f.rootDir, 'config.ts'),
    'export const t = "very long source";\n'.repeat(2500),
  );
  const run = await f.run(
    [{ read: ['config.ts', 'helper.ts'], analyse: ['cli.ts'] }, { enough: true }],
    { ...config, contextTokens: 32768, contextCharBudget: 60000 },
  );
  expect(core.analyse).toHaveBeenCalledWith(
    expect.objectContaining({ contextPaths: ['helper.ts'] }),
  );
  expect(run.result.source.lines('config.ts')).toHaveLength(2501);
});

it('ограничивает неявный контекст профилем модели анализа', async () => {
  const f = await fixture();
  await writeFile(join(f.rootDir, 'config.ts'), 'export const t = "long source";\n'.repeat(500));
  await f.run([{ read: ['config.ts', 'helper.ts'], analyse: ['cli.ts'] }, { enough: true }], {
    ...config,
    contextTokens: 72_000,
    heavyModel: 'small',
    budget: { models: { small: { requestTokens: 8_192 } } },
  });
  expect(core.analyse).toHaveBeenCalledWith(
    expect.objectContaining({ contextPaths: ['helper.ts'] }),
  );
});

it('permits a justified expansion but blocks a return to already analysed evidence', async () => {
  const f = await fixture();
  const run = await f.run([
    { read: ['config.ts'], analyse: ['cli.ts'], contexts: { 'cli.ts': ['config.ts'] } },
    {
      read: ['helper.ts'],
      analyse: ['cli.ts'],
      contexts: { 'cli.ts': ['helper.ts'] },
      reanalyse: { 'cli.ts': 'Новый вызывающий уточняет передачу аргумента' },
    },
    {
      analyse: ['cli.ts'],
      contexts: { 'cli.ts': ['config.ts'] },
      reanalyse: { 'cli.ts': 'Проверить ещё раз' },
    },
  ]);
  expect(core.analyse).toHaveBeenCalledTimes(2);
  expect(run.result.rounds).toBe(3);
  const saved = await f.store.getFile('cli.ts');
  expect(Object.keys(saved!.dependencies)).toEqual(['helper.ts']);
});

it('recognises a persisted analysis loaded through read and does not run it again', async () => {
  const f = await fixture();
  await f.run([{ read: ['config.ts'], analyse: ['cli.ts'] }, { enough: true }]);
  const next = await f.run([
    { read: ['cli.ts'] },
    { read: ['helper.ts'], analyse: ['cli.ts'] },
    { enough: true },
  ]);
  expect(core.analyse).toHaveBeenCalledTimes(1);
  expect(next.prompts[1]).toContain('analysis');
  expect(next.result.limitation).toBeUndefined();
});

it('does not treat a repeated search or an unchanged finding as new research', async () => {
  const f = await fixture();
  const finding = { text: 'CLI принимает аргументы.', sources: ['cli.ts'] };
  const run = await f.run([
    { read: ['cli.ts'] },
    { queries: ['helper'], findings: [finding] },
    { queries: ['  HELPER  '], findings: [finding] },
  ]);
  expect(f.search).toHaveBeenCalledTimes(1);
  expect(run.result.rounds).toBe(3);
  expect(
    run.events.filter((event) => event.type === 'research' && event.note === finding.text),
  ).toHaveLength(1);
  expect(run.prompts[2]).toContain(finding.text);
});

it('shows missing source lines without rerunning authors, and a repeated subset adds no progress', async () => {
  const f = await fixture();
  await writeFile(
    join(f.rootDir, 'cli.ts'),
    Array.from({ length: 180 }, (_, index) =>
      index === 179 ? 'export const decisiveTail = "--dir";' : `// source line ${index + 1}`,
    ).join('\n'),
  );
  const run = await f.run([
    { analyse: ['cli.ts'] },
    { inspect: [{ path: 'cli.ts', fromLine: 175, toLine: 180 }] },
    { inspect: [{ path: 'cli.ts', fromLine: 179, toLine: 180 }], analyse: ['cli.ts'] },
  ]);
  expect(core.analyse).toHaveBeenCalledTimes(1);
  expect(run.prompts[2]).toContain('180: export const decisiveTail');
  expect(
    run.events.filter((event) => event.type === 'reading' && event.path === 'cli.ts'),
  ).toHaveLength(1);
  expect(run.result.rounds).toBe(3);
});

it('can inspect a narrow range hidden by the budget of an earlier broad request', async () => {
  const f = await fixture();
  await writeFile(
    join(f.rootDir, 'cli.ts'),
    Array.from({ length: 200 }, (_, index) =>
      index === 99
        ? `const buried = "external directory"; // ${'padding '.repeat(30)}`
        : `// ${'filler '.repeat(30)}`,
    ).join('\n'),
  );
  const run = await f.run(
    [
      { read: ['cli.ts'] },
      { inspect: [{ path: 'cli.ts', fromLine: 1, toLine: 200 }] },
      { inspect: [{ path: 'cli.ts', fromLine: 100, toLine: 100 }] },
      { enough: true },
    ],
    { ...config, contextCharBudget: 9000 },
  );
  expect(run.prompts[2]).not.toContain('const buried');
  expect(run.prompts[3]).toContain('100: const buried = "external directory";');
  expect(core.analyse).not.toHaveBeenCalled();
  expect(run.result.limitation).toBeUndefined();
  expect(run.result.source.research?.excerpts).toContainEqual(
    expect.objectContaining({
      path: 'cli.ts',
      fromLine: 100,
      toLine: 100,
      text: expect.stringContaining('const buried = "external directory";'),
    }),
  );
});
