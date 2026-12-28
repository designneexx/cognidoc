import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createResearchControl, controlledLlm } from '../chat/control';
import type { ChatEvent } from '../chat/events';
import { loadRagConfig } from '../config';
import type { RawPage } from '../corpus/types';
import { createMemoryResearchStore } from '../index-store/research-store';
import type { CompleteParams, Llm } from '../llm';
import { createExplorer } from '../research/explore';
import { readResearchFile } from '../research/files';
import { sourceCheck } from '../research/freshness';
import { createQuestionGuidance } from '../research/questions';

const core = vi.hoisted(() => ({ analyse: vi.fn(), inspect: vi.fn() }));
vi.mock('@cognidoc/core', () => ({
  analyseSelectedFiles: core.analyse,
  inspectSelectedFiles: core.inspect,
}));
const roots: string[] = [];
const digest = (text: string): string => createHash('sha256').update(text).digest('hex');
const page = (path: string): RawPage => ({
  relPath: path,
  title: path,
  purpose: 'Проверенный разбор',
  nodes: [],
});
const decision = (input: Record<string, unknown>) =>
  JSON.stringify({
    read: [],
    analyse: [],
    list: [],
    queries: [],
    findings: [],
    enough: false,
    ...input,
  });
const config = loadRagConfig({ models: { router: 'test', answer: 'test', heavy: 'test' } });

function llm(replies: Record<string, unknown>[]): Llm & { prompts: string[] } {
  const prompts: string[] = [];
  return {
    prompts,
    complete: vi.fn(async (params: CompleteParams) => {
      prompts.push(params.messages.map((message) => message.content).join('\n'));
      const reply = replies.shift();
      if (!reply) throw new Error('Unexpected planning round');
      return decision(reply);
    }),
    completeFull: vi.fn(),
    stream: vi.fn(),
  };
}
async function fixture(files: Record<string, string>) {
  const rootDir = await mkdtemp(join(tmpdir(), 'adaptive-research-'));
  roots.push(rootDir);
  for (const [path, text] of Object.entries(files)) {
    await mkdir(join(rootDir, path, '..'), { recursive: true });
    await writeFile(join(rootDir, path), text);
  }
  const store = createMemoryResearchStore();
  const events: ChatEvent[] = [];
  const control = createResearchControl();
  const options = { rootDir, store, settings: {} };
  const run = async (model: Llm, question = 'Как устроен код?') =>
    createExplorer(options)({
      question,
      llm: controlledLlm(model, control),
      config,
      control,
      emit: (event) => events.push(event),
    });
  return { rootDir, store, events, control, options, run };
}
beforeEach(() => {
  vi.clearAllMocks();
  core.inspect.mockImplementation(async ({ rootDir, paths, contextPaths = [] }) => {
    if (!paths.length) throw new Error('At least one selected file is required');
    return {
      fingerprints: Object.fromEntries(
        await Promise.all(
          [...paths, ...contextPaths].map(async (path: string) => [
            path,
            digest(await readFile(join(rootDir, path), 'utf8')),
          ]),
        ),
      ),
      configFingerprint: 'cfg',
      rulesVersion: 'rules',
    };
  });
  core.analyse.mockImplementation(async (params) => ({
    ...(await core.inspect(params)),
    pages: Object.fromEntries(params.paths.map((path: string) => [path, page(path)])),
    complete: true,
    failures: [],
    usage: {},
  }));
});
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('adaptive file research', () => {
  it('сверяет с публикацией по содержимому, старые снимки без хэша не считает подтверждёнными', async () => {
    const f = await fixture({ 'a.ts': 'новое' });
    const file = await readResearchFile(f.rootDir, 'a.ts', f.control.signal);
    const info = await stat(join(f.rootDir, 'a.ts'), { bigint: true });
    const older = {
      project: 'demo',
      generatedAt: '2020-01-01T00:00:00.000Z',
      pages: { 'a.ts': page('a.ts') },
    };
    const newer = { ...older, generatedAt: '2050-01-01T00:00:00.000Z' };
    const generation = {
      mode: 'full' as const,
      complete: true,
      dryRun: false,
      sourceFingerprint: 's',
      configFingerprint: 'c',
      rulesVersion: 'v1',
      fileFingerprints: { 'a.ts': file.fingerprint },
    };
    const check = sourceCheck(file.path, file, { ...older, generation });
    expect(check).toMatchObject({
      status: 'current',
      modifiedAt: info.mtime.toISOString(),
      publishedAt: older.generatedAt,
    });
    if (info.birthtimeMs > 0) expect(check.createdAt).toBe(info.birthtime.toISOString());
    expect(Date.parse(check.readAt!)).toBeGreaterThan(0);
    generation.fileFingerprints['a.ts'] = digest('другое');
    expect(sourceCheck(file.path, file, { ...newer, generation })).toMatchObject({
      status: 'stale',
      reread: true,
    });
    expect(sourceCheck(file.path, file, older).status).toBe('stale');
    expect(sourceCheck(file.path, file, newer).status).toBe('unknown');
    expect(sourceCheck(file.path, file, { ...newer, pages: {} }).status).toBe('new');
    expect(sourceCheck(file.path, undefined, newer).status).toBe('unavailable');
  });

  it('перед написанием ответа перечитывает изменённый файл и отбрасывает прежние заметки и диапазоны', async () => {
    const f = await fixture({ 'a.ts': 'старое' });
    const model = llm([
      { inspect: [{ path: 'a.ts', fromLine: 1, toLine: 1 }] },
      {
        enough: true,
        findings: [{ text: 'старый факт', sources: ['a.ts'] }],
        fileDescriptions: [{ path: 'a.ts', description: 'старое описание' }],
      },
    ]);
    const complete = model.complete;
    model.complete = async (params) => {
      const answer = await complete(params);
      if (model.prompts.length === 2) await writeFile(join(f.rootDir, 'a.ts'), 'новое');
      return answer;
    };
    const result = await f.run(model);
    expect(result.source.pages[0]?.raw).toBe('новое');
    expect(result.sufficiency).toEqual({
      status: 'unknown',
      reason: 'research_sources_changed',
      gaps: [],
    });
    expect(result.source.research).toEqual({ findings: [], fileDescriptions: [], excerpts: [] });
    expect(result.sourceChecks?.[0]).toMatchObject({
      path: 'a.ts',
      changedDuring: true,
      reread: true,
    });
    expect(await result.recheck?.()).toBe(false);
    expect(model.prompts).toHaveLength(2);
  });

  it('находит изменения с тем же mtime после ответа, восстанавливает появившийся путь и исключает удалённый', async () => {
    const f = await fixture({ 'a.ts': 'AAA', 'b.ts': 'BBB' });
    const path = join(f.rootDir, 'a.ts');
    const time = new Date('2025-03-01T00:00:00Z');
    await utimes(path, time, time);
    const model = llm([{ read: ['a.ts', 'b.ts', 'c.ts'] }, { enough: true }]);
    const initial = await f.run(model);
    expect(initial.sufficiency).toBeUndefined();
    expect(await initial.recheck!()).toBe(false);
    await writeFile(path, 'CCC');
    await utimes(path, time, time);
    await rm(join(f.rootDir, 'b.ts'));
    await writeFile(join(f.rootDir, 'c.ts'), 'DDD');
    expect(await initial.recheck!()).toBe(true);
    expect(initial.sourceChecks?.every((check) => check.changedDuring)).toBe(true);
    const current = await initial.refresh!();
    expect(current.sufficiency).toEqual({
      status: 'unknown',
      reason: 'research_sources_changed',
      gaps: ['Не удалось получить материал по пути b.ts.'],
    });
    expect(initial.source.lines('a.ts')).toEqual(['AAA']);
    expect(current.source.lines('a.ts')).toEqual(['CCC']);
    expect(current.source.lines('b.ts')).toEqual([]);
    expect(current.source.lines('c.ts')).toEqual(['DDD']);
    expect(current.sourceChecks).toContainEqual(
      expect.objectContaining({ path: 'b.ts', status: 'unavailable', changedDuring: true }),
    );
    expect(await current.recheck!()).toBe(false);
    expect(model.prompts).toHaveLength(2);
    f.control.stop();
    await expect(current.recheck!()).rejects.toThrow('остановлено');
  });

  it('исключает анализ из кеша при изменении скрытого контекста после написания ответа', async () => {
    const f = await fixture({ 'a.ts': 'AAA', 'b.ts': 'BBB' });
    await f.run(llm([{ read: ['b.ts'], analyse: ['a.ts'] }, { enough: true }]));
    const initial = await f.run(llm([{ read: ['a.ts'] }, { enough: true }]));
    expect(initial.source.pages[0]?.text).toContain('Проверенный разбор');
    await writeFile(join(f.rootDir, 'b.ts'), 'DDD');
    expect(await initial.recheck!()).toBe(true);
    const current = await initial.refresh!();
    expect(current.source.pages[0]?.text).not.toContain('Проверенный разбор');
    expect(current.sourceChecks).toContainEqual(
      expect.objectContaining({ path: 'b.ts', changedDuring: true }),
    );
    expect(await current.recheck!()).toBe(false);
    expect(core.analyse).toHaveBeenCalledTimes(1);
    await rm(join(f.rootDir, 'a.ts'));
    expect(await current.recheck!()).toBe(true);
    const missing = await current.refresh!();
    expect(missing.paths).toEqual([]);
    expect(missing.source.pages).toEqual([]);
    expect(missing.sourceChecks).toContainEqual(
      expect.objectContaining({ path: 'a.ts', status: 'unavailable', changedDuring: true }),
    );
  });

  it('отмечает изменение одной даты без повтора генерации', async () => {
    const f = await fixture({ 'a.ts': 'const x = 1' });
    const model = llm([{ read: ['a.ts'] }, { enough: true }]);
    const initial = await f.run(model);
    const earlier = new Date('2010-01-01T00:00:00.000Z');
    await utimes(join(f.rootDir, 'a.ts'), earlier, earlier);
    expect(await initial.recheck!()).toBe(false);
    expect(initial.sourceChecks?.[0]).toMatchObject({
      modifiedAt: earlier.toISOString(),
      changedDuring: true,
      reread: true,
    });
    expect(model.prompts).toHaveLength(2);
  });

  it('передаёт собственный объём файла при чтении, обновлении описания и выдаче из кеша', async () => {
    const text = ['function add(n) {', '  // шаг', '  n++;', '', '  return n;', '}', ''].join(
      '\r\n',
    );
    const f = await fixture({ 'add.ts': text });
    for (const stage of ['source', 'cache']) {
      f.events.length = 0;
      const model = llm([
        { read: ['add.ts'] },
        {
          enough: true,
          fileDescriptions: [{ path: 'add.ts', description: 'Увеличивает число на единицу.' }],
        },
      ]);
      await f.run(model);
      expect(f.events.find((event) => event.type === 'reading')?.source).toEqual({
        state: 'ok',
        chars: text.length,
        codeLines: 2,
      });
      const updates = f.events.filter((event) => event.type === 'research-file');
      expect(updates.map((event) => [event.stage, event.codeLines])).toEqual([
        [stage, 2],
        [stage, 2],
      ]);
      expect(model.prompts.join('\n')).not.toContain('codeLines');
    }
    expect(core.analyse).not.toHaveBeenCalled();
  });

  it('получает описания из текущего шага, включая enough, без повторного чтения и анализа', async () => {
    const f = await fixture({ 'a.ts': 'export const a = 1;', 'b.ts': 'export const b = 2;' });
    const description =
      'Экспортирует константу a со значением 1. Она используется как начальное значение.';
    const model = llm([
      {
        read: ['a.ts'],
        fileDescriptions: [{ path: 'a.ts', description: 'До чтения не доверяем' }],
      },
      { read: ['b.ts'], fileDescriptions: [{ path: './a.ts', description }] },
      {
        enough: true,
        fileDescriptions: [
          { path: 'a.ts', description },
          { path: 'b.ts', description: 'Экспортирует константу b со значением 2.' },
          { path: 'unknown.ts', description: 'Непрочитанный путь' },
          { path: '../outside.ts', description: 'За пределами проекта' },
        ],
      },
    ]);
    const result = await f.run(model);
    const descriptions = f.events.filter((event) => event.type === 'research-file');
    expect(descriptions.filter((event) => event.descriptionKind === 'research')).toEqual([
      expect.objectContaining({ path: 'a.ts', description, round: 2, stage: 'source' }),
      expect.objectContaining({
        path: 'b.ts',
        description: 'Экспортирует константу b со значением 2.',
        round: 3,
      }),
    ]);
    expect(descriptions[0]).toMatchObject({ descriptionKind: 'pending', description: '' });
    expect(f.events.filter((event) => event.type === 'reading').map((event) => event.path)).toEqual(
      ['a.ts', 'b.ts'],
    );
    expect(model.prompts[1]).toContain('export const a = 1;');
    expect(model.prompts[2]).toContain('описание для графа: готово');
    expect(result.source.pages[0]?.raw).toBe('export const a = 1;');
    expect(result.source.research?.fileDescriptions).toEqual([
      { path: 'a.ts', description },
      { path: 'b.ts', description: 'Экспортирует константу b со значением 2.' },
    ]);
    expect((await f.store.getFile('a.ts'))?.documentation).toMatchObject({ level: 'source' });
    expect(model.complete).toHaveBeenCalledTimes(3);
    expect(core.analyse).not.toHaveBeenCalled();
  });

  it('передаёт графу описания анализа и кеша только после успешного чтения', async () => {
    const f = await fixture({ 'a.ts': 'export const a = 1;', 'b.ts': 'export const b = 2;' });
    await f.run(llm([{ read: ['b.ts'], analyse: ['a.ts'] }, { enough: true }]));
    const first = f.events.filter((event) => event.type === 'research-file');
    expect(first.map((event) => [event.path, event.stage])).toEqual([
      ['b.ts', 'source'],
      ['a.ts', 'documentation'],
    ]);
    expect(first[1]?.description).toContain('Проверенный разбор');
    expect(first.map((event) => event.descriptionKind)).toEqual(['pending', 'analysis']);
    f.events.length = 0;
    await f.run(llm([{ read: ['a.ts', 'b.ts', 'missing.ts'] }, { enough: true }]));
    const reused = f.events.filter((event) => event.type === 'research-file');
    expect(reused.map((event) => [event.path, event.stage])).toEqual([
      ['a.ts', 'cache'],
      ['b.ts', 'cache'],
    ]);
    expect(reused[0]?.description).toBe(first[1]?.description);
    expect(reused.map((event) => event.descriptionKind)).toEqual(['analysis', 'pending']);
    expect(core.analyse).toHaveBeenCalledTimes(1);
  });

  it('первый шаг только с декомпозицией вопросов продолжается выбором материалов', async () => {
    const f = await fixture({ 'a.ts': 'A' });
    const model = llm([{ questions: ['Что делает a?'] }, { read: ['a.ts'] }, { enough: true }]);
    const result = await f.run(model);
    expect(result.paths).toEqual(['a.ts']);
    expect(model.complete).toHaveBeenCalledTimes(3);
    expect(result.limitation).toBeUndefined();
    expect(result.sufficiency).toMatchObject({
      status: 'sufficient',
      questions: ['Что делает a?'],
    });
  });
  it('сохраняет только открытые вопросы и недоступные пути при повторе без нового материала', async () => {
    const f = await fixture({ 'a.ts': 'A' });
    const result = await f.run(
      llm([
        {
          read: ['a.ts', 'missing.ts', '../private.ts', '.env'],
          questions: ['Что делает a?', 'Кто вызывает a?'],
        },
        {
          read: ['a.ts'],
          resolvedQuestions: [
            { id: 'q1', sources: ['a.ts'] },
            { id: 'q2', sources: ['missing.ts'] },
          ],
          findings: [{ text: 'Непроверенное утверждение', sources: ['a.ts'] }],
        },
      ]),
    );
    expect(result.sufficiency).toEqual({
      status: 'insufficient',
      reason: 'no_new_material',
      gaps: ['При чтении missing.ts не найден запрошенный путь.', 'Кто вызывает a?'],
      questions: ['Кто вызывает a?'],
    });
    expect(result.limitation).not.toMatch(/ENOENT|private|\.env/);
    expect(result.limitation).not.toContain(f.rootDir);
  });
  it('объясняет отказ в доступе, не передавая ошибку провайдера или историю в отчёт', async () => {
    const f = await fixture({ 'a.ts': 'A', 'b.ts': 'B' });
    core.inspect.mockRejectedValueOnce(Object.assign(new Error('private-id'), { code: 'EACCES' }));
    const result = await f.run(llm([{ read: ['a.ts', 'b.ts'] }, { read: ['b.ts'] }]), 'история');
    expect(result.sufficiency?.gaps).toEqual(['При чтении a.ts отказано в доступе.']);
    expect(result.limitation).not.toMatch(/private-id|EACCES|история/);
  });
  it.each([
    { files: 12, batch: 1, reason: 'research_round_limit' },
    { files: 60, batch: 12, reason: 'research_file_limit' },
  ])('отличает предел шагов от предела файлов ($reason)', async ({ files, batch, reason }) => {
    const paths = Array.from({ length: files }, (_, i) => `part-${i}.ts`);
    const f = await fixture(Object.fromEntries(paths.map((path) => [path, '// file'])));
    const result = await f.run(
      llm(
        Array.from({ length: files / batch }, (_, i) => ({
          read: paths.slice(i * batch, (i + 1) * batch),
        })),
      ),
    );
    expect(result.paths).toHaveLength(files);
    expect(result.sufficiency).toEqual({ status: 'insufficient', reason, gaps: [] });
  });
  it('честно обозначает неисследованный фокус, полученный на последнем шаге', async () => {
    const files = Object.fromEntries(
      Array.from({ length: 11 }, (_, index) => [`part-${index}.ts`, `part ${index}`]),
    );
    const f = await fixture(files);
    const guidance = createQuestionGuidance((event) => f.events.push(event));
    const model = llm([
      ...Object.keys(files).map((path, index) => ({
        read: [path],
        ...(index === 0 ? { questions: ['Исходный', 'Новый'] } : {}),
      })),
      { enough: true },
    ]);
    const complete = model.complete;
    let calls = 0;
    model.complete = async (params) => {
      const value = await complete(params);
      if (++calls === 12) guidance.focus(['q2'], 'Новая цель');
      return value;
    };
    const result = await createExplorer(f.options)({
      question: 'Исходный',
      llm: controlledLlm(model, f.control),
      config,
      control: f.control,
      guidance,
      emit: (event) => f.events.push(event),
    });
    expect(result.limitation).toContain('Новый фокус получен');
    expect(result.sufficiency).toEqual({
      status: 'unknown',
      reason: 'research_focus_changed',
      gaps: ['Новый'],
      questions: ['Новый'],
    });
    expect(guidance.snapshot().accepting).toBe(false);
    expect(calls).toBe(12);
  });
  it('публикует вопросы до первого чтения и применяет выбор к следующему шагу без старых действий', async () => {
    const f = await fixture({ 'a.ts': 'A', 'b.ts': 'B' });
    let selected = false;
    const emit = (event: ChatEvent): void => {
      f.events.push(event);
      if (event.type === 'research-questions' && event.items.length && !selected) {
        selected = true;
        expect(f.events.some((item) => item.type === 'reading')).toBe(false);
        guidance.focus(['q2'], 'Только второй пункт');
      }
    };
    const guidance = createQuestionGuidance(emit);
    const model = llm([
      { questions: ['Первый пункт', 'Второй пункт'], read: ['a.ts'] },
      { read: ['b.ts'] },
      { enough: true },
    ]);
    const result = await createExplorer(f.options)({
      question: 'Оба пункта',
      llm: controlledLlm(model, f.control),
      config,
      control: f.control,
      guidance,
      emit,
    });
    expect(result.paths).toEqual(['b.ts']);
    expect(model.prompts[1]).toContain('Только второй пункт');
    expect(model.prompts[1]).toContain('"selectedIds":["q2"]');
    expect(guidance.snapshot().accepting).toBe(false);
  });

  it('изменение фокуса пока модель отвечает отменяет устаревшее enough', async () => {
    const f = await fixture({ 'a.ts': 'A', 'b.ts': 'B' });
    const guidance = createQuestionGuidance((event) => f.events.push(event));
    const replies = [
      { questions: ['Первый', 'Второй'], read: ['a.ts'] },
      { enough: true },
      { read: ['b.ts'] },
      { enough: true, resolvedQuestions: [{ id: 'q2', sources: ['b.ts'] }] },
    ];
    const model = llm(replies);
    const complete = model.complete;
    let calls = 0;
    model.complete = async (params) => {
      const value = await complete(params);
      if (++calls === 2) guidance.focus(['q2'], 'Уточни второй');
      return value;
    };
    const result = await createExplorer(f.options)({
      question: 'Оба',
      llm: controlledLlm(model, f.control),
      config,
      control: f.control,
      guidance,
      emit: (event) => f.events.push(event),
    });
    expect(result.paths).toEqual(['a.ts', 'b.ts']);
    expect(calls).toBe(4);
    expect(guidance.snapshot().items).toEqual([
      { id: 'q1', text: 'Первый', status: 'open' },
      { id: 'q2', text: 'Второй', status: 'resolved' },
    ]);
  });
  it('emits a source link once and does not repeat unrelated graph edges on subsequent sources or findings', async () => {
    const f = await fixture({
      'index.ts': 'import { cli } from "./cli";',
      'cli.ts': 'export const cli = 1;',
      'config.ts': 'export default {};',
    });
    core.analyse.mockImplementationOnce(async (params) => ({
      ...(await core.inspect(params)),
      complete: true,
      failures: [],
      usage: {},
      pages: {
        'index.ts': { ...page('index.ts'), dependsOn: [{ relPath: 'cli.ts', purpose: 'CLI' }] },
      },
    }));
    await f.run(llm([{ analyse: ['index.ts'] }, { enough: true }]));
    f.events.length = 0;
    await f.run(
      llm([
        { read: ['index.ts', 'cli.ts', 'config.ts'] },
        {
          enough: true,
          findings: [{ text: 'Точка входа подключает CLI.', sources: ['index.ts', 'cli.ts'] }],
        },
      ]),
    );
    const events = f.events.filter((event) => event.type === 'research');
    expect(events.filter((event) => event.kind === 'source')).toHaveLength(3);
    expect(events.flatMap((event) => event.edges)).toEqual([
      { from: 'index.ts', to: 'cli.ts', reason: 'Зависимость в разобранном исходнике' },
    ]);
    expect(
      events
        .filter((event) => event.kind === 'source')
        .every((event) => event.paths.every((path) => !event.note.includes(path))),
    ).toBe(true);
    expect(events.find((event) => event.kind === 'finding')?.edges).toEqual([]);
  });

  it('answers a package question using only manifests, without a full or targeted code analysis', async () => {
    const f = await fixture({
      'package.json': '{"name":"root","workspaces":["packages/*"]}',
      'packages/core/package.json': '{"name":"core","description":"Анализ кода"}',
      'packages/core/expensive.ts': 'export const unrelated = true;',
    });
    const model = llm([
      { read: ['package.json'], list: ['packages'] },
      { list: ['packages/core/'] },
      { read: ['packages/core/package.json'] },
      {
        enough: true,
        findings: [{ text: 'Core анализирует код.', sources: ['packages/core/package.json'] }],
      },
    ]);
    const result = await f.run(model, 'Какие пакеты есть и для чего они служат?');
    expect(result.paths).toEqual(['package.json', 'packages/core/package.json']);
    expect(result.source.research?.findings).toEqual([
      { text: 'Core анализирует код.', sources: ['packages/core/package.json'] },
    ]);
    expect(core.analyse).not.toHaveBeenCalled();
    expect(await f.store.getFile('packages/core/expensive.ts')).toBeUndefined();
    expect(f.events).toContainEqual(
      expect.objectContaining({ type: 'research', note: 'Core анализирует код.' }),
    );
  });

  it('expands to a second file only after inspecting the first and preserves its source text', async () => {
    const f = await fixture({
      'a.ts': 'import { b } from "./b"; export const a = b();',
      'b.ts': 'export const b = () => 42;',
    });
    const model = llm([{ read: ['a.ts'] }, { analyse: ['b.ts'] }, { enough: true }]);
    const result = await f.run(model);
    expect(model.prompts[1]).toContain('export const a = b()');
    expect(core.analyse).toHaveBeenCalledWith(
      expect.objectContaining({ paths: ['b.ts'], contextPaths: ['a.ts'] }),
    );
    expect(result.source.slice('b.ts', 1, 1)).toContain('42');
    expect(result.source.lines('unread.ts')).toEqual([]);
  });

  it('reuses documentation across questions and server instances; changed context invalidates it', async () => {
    const f = await fixture({ 'a.ts': 'export const a = 1;', 'b.ts': 'export const b = a;' });
    const steps = () => [{ read: ['a.ts'] }, { analyse: ['b.ts'] }, { enough: true }];
    await f.run(llm(steps()));
    await f.run(llm(steps()));
    expect(core.analyse).toHaveBeenCalledTimes(1);
    await writeFile(join(f.rootDir, 'a.ts'), 'export const a = 2;');
    await f.run(llm(steps()));
    expect(core.analyse).toHaveBeenCalledTimes(2);
  });

  it('does not persist a failed file analysis as ready', async () => {
    const f = await fixture({ 'a.ts': 'export const a = 1;' });
    core.analyse.mockResolvedValueOnce({
      pages: { 'a.ts': page('a.ts') },
      complete: false,
      failures: ['critic failed'],
    });
    await expect(f.run(llm([{ analyse: ['a.ts'] }]))).rejects.toThrow(
      'Не удалось получить исходники',
    );
    expect(await f.store.getFile('a.ts')).toBeUndefined();
    await f.run(llm([{ analyse: ['a.ts'] }, { enough: true }]));
    expect(core.analyse).toHaveBeenCalledTimes(2);
  });

  it('rejects paths outside the project and ungrounded progressive findings', async () => {
    const f = await fixture({ 'package.json': '{"name":"fixture"}' });
    const model = llm([
      {
        read: ['package.json', '../secret'],
        findings: [{ text: 'invented', sources: ['secret'] }],
      },
      { enough: true },
    ]);
    const result = await f.run(model);
    expect(result.paths).toEqual(['package.json']);
    expect(result.source.research?.findings).toEqual([]);
    expect(f.events.some((event) => event.type === 'research' && event.note === 'invented')).toBe(
      false,
    );
  });

  it('stopping interrupts the active core call, schedules no next call and writes no unfinished document', async () => {
    const f = await fixture({ 'a.ts': 'export const a = 1;' });
    let active: AbortSignal | undefined;
    core.analyse.mockImplementation(
      ({ signal }) =>
        new Promise((_resolve, reject) => {
          active = signal;
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        }),
    );
    const model = llm([{ analyse: ['a.ts'] }, { enough: true }]);
    const pending = f.run(model);
    const rejection = expect(pending).rejects.toThrow('Исследование остановлено');
    await vi.waitFor(() => expect(active).toBeDefined());
    f.control.stop();
    await rejection;
    expect(active?.aborted).toBe(true);
    expect(model.complete).toHaveBeenCalledTimes(1);
    expect(await f.store.getFile('a.ts')).toBeUndefined();
  });

  it.each([true, false])(
    'передаёт адресные строки до оценки достаточности и только из каталога, parent=%s',
    async (withParent) => {
      const path = 'src/code.ts';
      const f = await fixture({
        [path]: Array.from({ length: 1400 }, (_, i) => '// маркер ' + (i + 1)).join('\n'),
        'src/absent.ts': 'Вне опубликованного каталога',
        'previous.ts': 'Старый маршрут',
      });
      const model = llm([{ enough: true }, { enough: true }]);
      const parent = {
        id: 'id',
        token: 'token',
        question: 'Откуда это следует?',
        state: 'completed' as const,
        answer: 'Не всё исследовано',
        createdAt: '',
        updatedAt: '',
        trace: [{ paths: ['previous.ts'] }],
      };
      const result = await createExplorer({
        ...f.options,
        initial: { project: 'demo', pages: { [path]: page(path) } },
      })({
        question: 'Продолжай',
        llm: controlledLlm(model, f.control),
        config,
        control: f.control,
        emit: (event) => f.events.push(event),
        parent: withParent ? parent : undefined,
        continuationRead: [
          { path, fromLine: 777, toLine: 778 },
          { path, fromLine: 777, toLine: 778 },
          { path: 'src/absent.ts' },
          { path: '../elsewhere.ts' },
          { path: '.env' },
        ],
      });
      expect(result.paths).toEqual(withParent ? [path, 'previous.ts'] : [path]);
      expect(result.continuationLimit).toContain('1 из 4');
      expect(model.prompts[0]).toContain('// маркер 777');
      expect(result.source.research?.excerpts).toEqual([
        { path, fromLine: 777, toLine: 778, text: '// маркер 777\n// маркер 778' },
      ]);
      expect(f.events.filter((e) => e.type === 'reading' && e.path === path)).toHaveLength(1);
    },
  );

  it('a refinement continues with previous files, and can select additional implementations', async () => {
    const f = await fixture({ 'a.ts': 'export const a = 1;', 'b.ts': 'export const b = 2;' });
    await f.run(llm([{ analyse: ['a.ts'] }, { enough: true }]));
    const parent = {
      id: 'id',
      token: 'token',
      question: 'Как устроен код?',
      state: 'completed' as const,
      answer: 'Ответ',
      createdAt: '',
      updatedAt: '',
      trace: [{ paths: ['a.ts'] }],
    };
    const model = llm([{ questions: ['Уточни роль b'] }, { analyse: ['b.ts'] }, { enough: true }]);
    const result = await createExplorer(f.options)({
      question: 'Уточни роль b',
      llm: controlledLlm(model, f.control),
      config,
      control: f.control,
      emit: (event) => f.events.push(event),
      parent,
    });
    expect(result.paths).toEqual(['a.ts', 'b.ts']);
    expect(model.prompts[1]).toContain('a.ts (analysis)');
    expect(core.analyse).toHaveBeenCalledTimes(2);
  });

  it('a refinement can read new files after its parent reached the file budget', async () => {
    const inherited = Array.from({ length: 60 }, (_, index) => `part-${index}.ts`);
    const f = await fixture(
      Object.fromEntries([...inherited, 'new.ts'].map((path) => [path, `// ${path}`])),
    );
    const parent = {
      id: 'id',
      token: 'token',
      question: 'Разбери код',
      state: 'completed' as const,
      answer: 'Не всё исследовано',
      createdAt: '',
      updatedAt: '',
      trace: [{ paths: inherited }],
    };
    const model = llm([
      { questions: ['Продолжи исследование'] },
      { read: ['new.ts'] },
      { enough: true },
    ]);
    const result = await createExplorer(f.options)({
      question: 'Продолжи исследование',
      llm: controlledLlm(model, f.control),
      config,
      control: f.control,
      emit: (event) => f.events.push(event),
      parent,
    });
    expect(result.paths).toHaveLength(61);
    expect(result.source.lines('new.ts')).toEqual(['// new.ts']);
    expect(result.limitation).toBeUndefined();
  });

  it('still discovers known paths when the semantic index is unavailable', async () => {
    const f = await fixture({ 'handler.ts': 'export const handler = 42;' });
    const model = llm([{ queries: ['handler'] }, { read: ['handler.ts'] }, { enough: true }]);
    const search = vi.fn().mockRejectedValue(new Error('Index unavailable'));
    const result = await createExplorer({ ...f.options, search })({
      question: 'Как работает handler?',
      llm: controlledLlm(model, f.control),
      config,
      control: f.control,
      emit: (event) => f.events.push(event),
    });
    expect(model.prompts[1]).toContain('НАЙДЕННЫЕ ПУТИ:\nhandler.ts');
    expect(result.paths).toEqual(['handler.ts']);
  });

  it('keeps every analysis action and lets the model select an earlier context file', async () => {
    const paths = Array.from({ length: 12 }, (_, index) => `part-${index}.ts`);
    const f = await fixture(
      Object.fromEntries([...paths, 'target.ts'].map((path) => [path, `// ${path}`])),
    );
    const model = llm([
      { read: paths, analyse: ['target.ts'], contexts: { 'target.ts': ['part-0.ts'] } },
      { enough: true },
    ]);
    const result = await f.run(model);
    expect(result.paths).toHaveLength(13);
    expect(core.analyse).toHaveBeenCalledWith(
      expect.objectContaining({ paths: ['target.ts'], contextPaths: ['part-0.ts'] }),
    );
    expect(result.limitation).toBeUndefined();
  });

  it('reads all context requested in a step before analysing its first file', async () => {
    const f = await fixture({ 'a.ts': 'export const a = b;', 'b.ts': 'export const b = 42;' });
    await f.run(
      llm([
        { read: ['a.ts', 'b.ts'], analyse: ['a.ts'], contexts: { 'a.ts': ['b.ts'] } },
        { enough: true },
      ]),
    );
    expect(core.analyse).toHaveBeenCalledOnce();
    expect(core.analyse).toHaveBeenCalledWith(
      expect.objectContaining({ paths: ['a.ts'], contextPaths: ['b.ts'] }),
    );
  });
});
