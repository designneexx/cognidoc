import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createResearchControl } from '../chat/control';
import { createMemoryResearchStore } from '../index-store/research-store';
import { createFileResearch } from '../research/cache';

const core = vi.hoisted(() => ({ inspect: vi.fn(), analyse: vi.fn() }));
vi.mock('@cognidoc/core', () => ({
  inspectSelectedFiles: core.inspect,
  analyseSelectedFiles: core.analyse,
}));
type Selection = { rootDir: string; paths: string[]; contextPaths?: string[] };
const directories: string[] = [];
const hash = (text: string): string => createHash('sha256').update(text).digest('hex');

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function inspect(selection: Selection) {
  const entries = await Promise.all(
    [...new Set([...selection.paths, ...(selection.contextPaths ?? [])])].map(async (path) => [
      path,
      hash(await readFile(join(selection.rootDir, path), 'utf8')),
    ]),
  );
  return {
    fingerprints: Object.fromEntries(entries),
    configFingerprint: 'config',
    rulesVersion: 'v1',
  };
}

async function analysed(selection: Selection) {
  return {
    ...(await inspect(selection)),
    complete: true,
    failures: [],
    pages: { 'entry.ts': { relPath: 'entry.ts', purpose: 'Verified' } },
  };
}

async function fixture() {
  const rootDir = await mkdtemp(join(tmpdir(), 'cognidoc-research-cache-'));
  directories.push(rootDir);
  await Promise.all([
    writeFile(join(rootDir, 'entry.ts'), 'entry'),
    writeFile(join(rootDir, 'context.ts'), 'context v1'),
  ]);
  const store = createMemoryResearchStore();
  const research = createFileResearch({ rootDir, store, settings: {} });
  return { rootDir, store, research };
}

beforeEach(() => {
  core.inspect.mockReset().mockImplementation(inspect);
  core.analyse.mockReset().mockImplementation(analysed);
});
afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe('идентичность контекста общего анализа', () => {
  it('обновляет обрезанные сведения старого source-кэша из полного абзаца без анализа модели', async () => {
    const { research, store, rootDir } = await fixture();
    await writeFile(
      join(rootDir, 'README.md'),
      '# Проект\n\nЯдро разбирает исходники,\nстроит документацию.\n',
    );
    await research('README.md', false, [], createResearchControl());
    const saved = (await store.getFile('README.md'))!;
    await store.putFile({
      ...saved,
      documentation: {
        level: 'source',
        page: { relPath: 'README.md', title: 'README.md', purpose: 'Ядро разбирает исходники,' },
        annotation: 'Сохраняем дополнительные поля документа',
      },
    });
    const legacy = await store.getFile('README.md');
    const restarted = createFileResearch({ rootDir, store, settings: {} });
    const refreshed = await restarted('README.md', false, [], createResearchControl());
    expect(refreshed).toMatchObject({
      level: 'source',
      reused: true,
      page: { purpose: 'Ядро разбирает исходники, строит документацию.' },
    });
    expect(await store.getFile('README.md')).toEqual(legacy);
    expect(core.analyse).not.toHaveBeenCalled();
  });

  it('не заменяет готовый анализ исходником после ограниченного окном расширения контекста', async () => {
    const { research, store, rootDir } = await fixture();
    const original = await research('entry.ts', true, [], createResearchControl());
    const saved = await store.getFile('entry.ts');
    expect(original.level).toBe('analysis');
    core.analyse.mockImplementationOnce(async (selection: Selection) => ({
      ...(await analysed(selection)),
      complete: false,
      failures: ['context-limited: контекст сокращён до окна модели'],
    }));
    const partial = await research('entry.ts', true, ['context.ts'], createResearchControl());
    expect(partial).toMatchObject({
      level: 'source',
      limitation: expect.stringContaining('окном'),
    });
    expect(await store.getFile('entry.ts')).toEqual(saved);
    const restarted = createFileResearch({ rootDir, store, settings: {} });
    const reused = await restarted('entry.ts', true, [], createResearchControl());
    expect(reused).toMatchObject({ level: 'analysis', reused: true, page: original.page });
    expect(core.analyse).toHaveBeenCalledTimes(2);
  });

  it('ограниченный окном анализ оставляет исходник доступным и не кэшируется как полный', async () => {
    const { research, store } = await fixture();
    core.analyse.mockImplementationOnce(async (selection: Selection) => ({
      ...(await analysed(selection)),
      complete: false,
      failures: ['context-limited: контекст сокращён до окна модели'],
    }));
    const partial = await research('entry.ts', true, ['context.ts'], createResearchControl());
    expect(partial).toMatchObject({
      level: 'source',
      text: 'entry',
      limitation: expect.stringContaining('inspect'),
    });
    expect(partial.page.purpose).not.toBe('Verified');
    expect((await store.getFile('entry.ts'))?.documentation).toMatchObject({ level: 'source' });
    const full = await research('entry.ts', true, [], createResearchControl());
    expect(full.level).toBe('analysis');
    expect(core.analyse).toHaveBeenCalledTimes(2);
  });

  it('сохранённый анализ возвращает фактический контекст при запросе его подмножества и чтении', async () => {
    const { research, rootDir, store } = await fixture();
    await writeFile(join(rootDir, 'second.ts'), 'second');
    const original = await research(
      'entry.ts',
      true,
      ['context.ts', 'second.ts'],
      createResearchControl(),
    );
    expect(original.dependencies).toEqual({
      'context.ts': hash('context v1'),
      'second.ts': hash('second'),
    });
    const restarted = createFileResearch({ rootDir, store, settings: {} });
    const subset = await restarted('entry.ts', true, ['context.ts'], createResearchControl());
    expect(subset.reused).toBe(true);
    expect(subset.dependencies).toEqual(original.dependencies);
    const hydrated = await restarted('entry.ts', false, [], createResearchControl());
    expect(hydrated.level).toBe('analysis');
    expect(hydrated.dependencies).toEqual(original.dependencies);
    expect(core.analyse).toHaveBeenCalledTimes(1);
  });

  it('новый анализ сообщает свой контекст, не выдавая объединение старых вариантов за один документ', async () => {
    const { research, rootDir } = await fixture();
    await writeFile(join(rootDir, 'second.ts'), 'second');
    await research('entry.ts', true, ['context.ts'], createResearchControl());
    const expanded = await research(
      'entry.ts',
      true,
      ['context.ts', 'second.ts'],
      createResearchControl(),
    );
    expect(expanded.dependencies).toEqual({
      'context.ts': hash('context v1'),
      'second.ts': hash('second'),
    });
    await writeFile(join(rootDir, 'context.ts'), 'context v2');
    const changed = await research('entry.ts', true, ['context.ts'], createResearchControl());
    expect(changed.dependencies).toEqual({ 'context.ts': hash('context v2') });
    expect(core.analyse).toHaveBeenCalledTimes(3);
  });

  it('чистое чтение исходника возвращает пустой контекст анализа', async () => {
    const { research } = await fixture();
    const source = await research('entry.ts', false, [], createResearchControl());
    expect(source.dependencies).toEqual({});
    expect(source.level).toBe('source');
    expect(core.analyse).not.toHaveBeenCalled();
  });

  it('два запроса одной версии файла и контекста разделяют один анализ', async () => {
    const { research } = await fixture();
    const finish = deferred();
    core.analyse.mockImplementation(async (selection: Selection) => {
      const result = await analysed(selection);
      await finish.promise;
      return result;
    });
    const one = research('entry.ts', true, ['context.ts'], createResearchControl());
    const two = research('entry.ts', true, ['context.ts'], createResearchControl());
    await vi.waitFor(() => expect(core.analyse).toHaveBeenCalledTimes(1));
    finish.resolve();
    const results = await Promise.all([one, two]);
    expect(results[0]?.page).toEqual(results[1]?.page);
    expect(core.analyse).toHaveBeenCalledTimes(1);
  });

  it('изменение контекста создаёт новый анализ, старый результат не перезаписывает новый кэш', async () => {
    const { research, rootDir, store } = await fixture();
    const finishes = [deferred(), deferred()];
    let started = 0;
    core.analyse.mockImplementation(async (selection: Selection) => {
      const index = started++;
      const result = await analysed(selection);
      await finishes[index]!.promise;
      return result;
    });
    const old = research('entry.ts', true, ['context.ts'], createResearchControl()).then(
      () => undefined,
      (error: unknown) => error,
    );
    await vi.waitFor(() => expect(started).toBe(1));
    await writeFile(join(rootDir, 'context.ts'), 'context v2');
    const fresh = research('entry.ts', true, ['context.ts'], createResearchControl());
    await vi.waitFor(() => expect(started).toBe(2));
    finishes[1]!.resolve();
    await expect(fresh).resolves.toMatchObject({ reused: false });
    finishes[0]!.resolve();
    expect(await old).toMatchObject({ message: expect.stringContaining('изменился') });
    expect((await store.getFile('entry.ts'))?.dependencies).toEqual({
      'context.ts': hash('context v2'),
    });
  });

  it('не смешивает ранее прочитанный целевой файл с новым снимком ядра', async () => {
    const { research, rootDir, store } = await fixture();
    core.inspect.mockImplementationOnce(async (selection: Selection) => {
      await writeFile(join(rootDir, 'entry.ts'), 'entry changed');
      return inspect(selection);
    });
    await expect(
      research('entry.ts', true, ['context.ts'], createResearchControl()),
    ).rejects.toThrow('изменился');
    expect(core.analyse).not.toHaveBeenCalled();
    expect(await store.getFile('entry.ts')).toBeUndefined();
  });

  it('проверяет исходный снимок контекста внутри результата анализа ядра', async () => {
    const { research, rootDir, store } = await fixture();
    core.analyse.mockImplementationOnce(async (selection: Selection) => {
      await writeFile(join(rootDir, 'context.ts'), 'context v2');
      return analysed(selection);
    });
    await expect(
      research('entry.ts', true, ['context.ts'], createResearchControl()),
    ).rejects.toThrow('изменился');
    expect(await store.getFile('entry.ts')).toBeUndefined();
  });

  it('не использует контекст, который отличается от материала текущего вопроса', async () => {
    const { research, store } = await fixture();
    await expect(
      research('entry.ts', true, ['context.ts'], createResearchControl(), {
        'context.ts': hash('older context'),
      }),
    ).rejects.toThrow('изменился');
    expect(core.analyse).not.toHaveBeenCalled();
    expect(await store.getFile('entry.ts')).toBeUndefined();
  });

  it('после паузы перепроверяет источники до сохранения готового анализа', async () => {
    const { research, rootDir, store } = await fixture();
    const finish = deferred();
    core.analyse.mockImplementation(async (selection: Selection) => {
      const result = await analysed(selection);
      await finish.promise;
      return result;
    });
    const control = createResearchControl();
    const result = research('entry.ts', true, ['context.ts'], control);
    await vi.waitFor(() => expect(core.analyse).toHaveBeenCalledTimes(1));
    control.pause();
    finish.resolve();
    await writeFile(join(rootDir, 'context.ts'), 'context v2');
    control.resume();
    await expect(result).rejects.toThrow('изменился');
    expect(await store.getFile('entry.ts')).toBeUndefined();
  });
});
