import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { contextInputTokens, estimateContextMessagesTokens } from '@cognidoc/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
      selection.paths.map((path) => [path, { relPath: path, purpose: 'Описание CLI', nodes: [] }]),
    ),
  }));
});
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture(replies: unknown[], runConfig = config) {
  const rootDir = await mkdtemp(join(tmpdir(), 'research-recovery-'));
  roots.push(rootDir);
  await Promise.all([
    writeFile(join(rootDir, 'README.md'), '# Example\nRun the CLI with --dir.'),
    writeFile(join(rootDir, 'cli.ts'), 'export const cli = true;'),
    writeFile(join(rootDir, 'obsolete.ts'), 'export const obsolete = true;'),
  ]);
  const events: ChatEvent[] = [];
  const control = createResearchControl();
  const complete = vi.fn<(params: CompleteParams) => Promise<string>>(async () => {
    if (!replies.length) throw new Error('Unexpected extra model call');
    const reply = replies.shift();
    return typeof reply === 'string' ? reply : JSON.stringify(reply);
  });
  const llm: Llm = { complete, completeFull: vi.fn(), stream: vi.fn() };
  const run = () =>
    createExplorer({ rootDir, store: createMemoryResearchStore(), settings: {} })({
      question: 'Как запустить CLI?',
      llm: controlledLlm(llm, control),
      config: runConfig,
      control,
      emit: (event) => events.push(event),
    });
  return { run, complete, events, control, rootDir };
}

describe('восстановление шага исследования после ответа модели', () => {
  it('принимает вопросы как объекты и пустые поля как null, сохраняя порядок вопросов и чтения', async () => {
    const f = await fixture([
      {
        questions: [{ id: 'model-id', text: 'Как запустить CLI?', status: 'resolved' }],
        resolvedQuestions: null,
        read: ['README.md'],
        analyse: null,
        list: null,
        queries: null,
        contexts: null,
        reanalyse: null,
        inspect: null,
        findings: null,
        note: null,
      },
      { enough: true, resolvedQuestions: [{ id: 'q1', sources: ['README.md'] }] },
    ]);
    const result = await f.run();
    expect(result.paths).toEqual(['README.md']);
    expect(result.limitation).toBeUndefined();
    expect(f.complete).toHaveBeenCalledTimes(2);
    const boardIndex = f.events.findIndex((event) => event.type === 'research-questions');
    const readIndex = f.events.findIndex((event) => event.type === 'reading');
    expect(boardIndex).toBeGreaterThanOrEqual(0);
    expect(boardIndex).toBeLessThan(readIndex);
    expect(f.events[boardIndex]).toMatchObject({
      items: [{ id: 'q1', text: 'Как запустить CLI?', status: 'open' }],
    });
    expect(core.analyse).not.toHaveBeenCalled();
  });

  it('исправляет формат до действий и выполняет анализ только из исправленного шага', async () => {
    const f = await fixture([
      { questions: [{ id: 'q1' }], read: ['obsolete.ts'], analyse: ['obsolete.ts'] },
      { questions: ['Как запустить CLI?'], read: ['README.md'], analyse: ['cli.ts'] },
      { enough: true },
    ]);
    const result = await f.run();
    expect(result.paths).toEqual(['README.md', 'cli.ts']);
    expect(result.calls).toBe(3);
    expect(f.complete).toHaveBeenCalledTimes(3);
    expect(f.events.filter((event) => event.type === 'reading').map((event) => event.path)).toEqual(
      ['README.md', 'cli.ts'],
    );
    expect(core.analyse).toHaveBeenCalledTimes(1);
    expect(core.analyse.mock.calls[0]?.[0].paths).toEqual(['cli.ts']);
    expect(
      f.complete.mock.calls[1]?.[0].messages.map((message) => message.content).join('\n'),
    ).toContain('questions');
  });

  it('исправляет ответ без JSON одним повтором, сохраняя исходную задачу', async () => {
    const f = await fixture([
      'Сейчас проверю README и найду команду запуска.',
      { questions: ['Как запустить CLI?'], read: ['README.md'] },
      { enough: true },
    ]);
    const result = await f.run();
    expect(result.paths).toEqual(['README.md']);
    expect(f.complete).toHaveBeenCalledTimes(3);
    expect(
      f.complete.mock.calls[1]?.[0].messages.map((message) => message.content).join('\n'),
    ).toContain('Как запустить CLI?');
  });

  it('останавливается после двух непригодных ответов и сообщает проблемное поле', async () => {
    const f = await fixture([{ read: [42] }, { read: [42] }]);
    await expect(f.run()).rejects.toThrow('read');
    expect(f.complete).toHaveBeenCalledTimes(2);
    expect(f.events.some((event) => event.type === 'reading')).toBe(false);
    expect(core.analyse).not.toHaveBeenCalled();
  });

  it('повтор с диагностикой укладывается в окно даже после чтения большого README', async () => {
    const f = await fixture(
      [
        { questions: ['Как запустить CLI?'], read: ['README.md'] },
        { read: [42] },
        { enough: true },
      ],
      loadRagConfig({ contextCharBudget: 8_000 }),
    );
    await writeFile(join(f.rootDir, 'README.md'), 'Run the CLI with --dir.\n'.repeat(4000));
    const result = await f.run();
    expect(result.paths).toEqual(['README.md']);
    expect(f.complete).toHaveBeenCalledTimes(3);
    for (const [params] of f.complete.mock.calls) {
      const chars = params.messages.reduce((total, message) => total + message.content.length, 0);
      expect(chars).toBeLessThanOrEqual(8_000);
    }
    expect(
      f.complete.mock.calls[2]?.[0].messages.map((message) => message.content).join('\n'),
    ).toContain('read[0]');
  });

  it('32K: русский исходник, адресный хвост и исправление шага помещаются с резервом ответа', async () => {
    const f = await fixture(
      [
        { questions: ['Как запустить CLI?'], read: ['README.md'] },
        { inspect: [{ path: 'README.md', fromLine: 3001, toLine: 3001 }] },
        { read: [42] },
        { enough: true },
      ],
      loadRagConfig({ contextTokens: 32_768, contextCharBudget: 60_000 }),
    );
    const lines = Array.from(
      { length: 3000 },
      (_, index) => `Строка ${index}: техническое описание внутренней реализации системы.`,
    );
    lines.push('TAIL_EVIDENCE: запуск CLI — cognidoc-gen generate --dir ./project');
    await writeFile(join(f.rootDir, 'README.md'), lines.join('\n'));
    const result = await f.run();
    expect(result.paths).toEqual(['README.md']);
    expect(result.limitation).toBeUndefined();
    expect(f.complete).toHaveBeenCalledTimes(4);
    for (const [params] of f.complete.mock.calls) {
      expect(estimateContextMessagesTokens(params.messages)).toBeLessThanOrEqual(
        contextInputTokens(32_768),
      );
    }
    expect(f.complete.mock.calls[3]?.[0].messages[1]?.content).toContain('TAIL_EVIDENCE');
    expect(f.complete.mock.calls[3]?.[0].messages[1]?.content).toContain('read[0]');
  });

  it('отмена после первого ответа не запускает исправление или чтение файлов', async () => {
    const f = await fixture([]);
    f.complete.mockImplementationOnce(async () => {
      f.control.stop();
      return JSON.stringify({ read: [42] });
    });
    await expect(f.run()).rejects.toMatchObject({ name: 'AbortError' });
    expect(f.complete).toHaveBeenCalledTimes(1);
    expect(f.events.some((event) => event.type === 'reading')).toBe(false);
    expect(core.analyse).not.toHaveBeenCalled();
  });
});
