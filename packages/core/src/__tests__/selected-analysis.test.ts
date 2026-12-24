import { createHash } from 'node:crypto';
import { existsSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthorRole } from '../config';
import type { CompletionRequest, Provider } from '../llm/provider';
import { stubFromShape } from '../system/io/json';
import { analyseSelectedFiles, inspectSelectedFiles } from '../system/orchestration/selected';
import { makeProject } from './fixture';

vi.mock('../system/io/logger', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../system/io/logger')>()),
  info: vi.fn(),
  itemStarted: vi.fn(),
  itemDone: vi.fn(),
  itemFailed: vi.fn(),
  warn: vi.fn(),
  step: vi.fn(),
  phase: vi.fn(),
  setUnits: vi.fn(),
}));

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const clean of cleanups.splice(0)) clean();
});
function project(files: Record<string, string>) {
  const fixture = makeProject(files);
  cleanups.push(fixture.cleanup);
  return fixture;
}

function client() {
  const requests: CompletionRequest[] = [];
  const provider: Provider = {
    async complete(request) {
      requests.push(request);
      let value = stubFromShape(request.shape, request.role);
      if (request.role === AuthorRole.Engineer)
        value = {
          title: 'Entry',
          purpose: 'Uses dependency',
          responsibilities: [],
          entities: ['entry'],
          claims: [
            {
              statement: 'entry uses lib',
              confidence: 1,
              evidence: [{ relPath: 'entry.ts', fromLine: 2, toLine: 2 }],
            },
          ],
          confidence: 1,
          openQuestions: [],
        };
      if (request.role === AuthorRole.AnatomyRoles) value = {};
      return { text: JSON.stringify(value), model: 'test', finishReason: 'stop' };
    },
  };
  return { requests, provider };
}

describe('адресный полноценный анализ', () => {
  it('соблюдает транспорт настроек при разборе исходника из Вики', async () => {
    const { rootDir } = project({ 'entry.ts': 'export const entry = 1;' });
    const complete = vi.fn().mockRejectedValue(new DOMException('stop', 'AbortError'));
    const other = { complete: vi.fn() };
    await expect(
      analyseSelectedFiles({
        rootDir,
        paths: ['entry.ts'],
        settings: { customLlm: { complete }, models: { fast: 'local' } },
        provider: other,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(complete).toHaveBeenCalledTimes(1);
    expect(other.complete).not.toHaveBeenCalled();
  });

  it('читает только выбранные файлы и контекст, сохраняет evidence и зависимости', async () => {
    const { rootDir } = project({
      'entry.ts': "import { lib } from './lib';\nexport const entry = lib;",
      'lib.ts': 'export const lib = 17;',
      'unrelated.ts': 'DO_NOT_READ_UNRELATED',
    });
    const llm = client();
    const result = await analyseSelectedFiles({
      rootDir,
      paths: ['entry.ts'],
      contextPaths: ['lib.ts'],
      provider: llm.provider,
    });
    expect(Object.keys(result.pages)).toEqual(['entry.ts']);
    expect(Object.keys(result.fingerprints).sort()).toEqual(['entry.ts', 'lib.ts']);
    expect(result.pages['entry.ts']?.claims[0]?.evidence).toEqual([
      { relPath: 'entry.ts', fromLine: 2, toLine: 2 },
    ]);
    expect(result.pages['entry.ts']?.dependsOn.map((item) => item.relPath)).toEqual(['lib.ts']);
    expect(llm.requests.some((request) => request.user.includes('DO_NOT_READ_UNRELATED'))).toBe(
      false,
    );
    expect(llm.requests.find((request) => request.role === AuthorRole.Engineer)?.user).toContain(
      'export const lib = 17;',
    );
    expect(llm.requests.map((request) => request.role)).toEqual(
      expect.arrayContaining([AuthorRole.Engineer, AuthorRole.AnatomyRoles, AuthorRole.Critic]),
    );
    expect(llm.requests.map((request) => request.role)).not.toEqual(
      expect.arrayContaining([AuthorRole.Architect, AuthorRole.Synthesist, AuthorRole.Writer]),
    );
    expect(existsSync(join(rootDir, 'philosophy-represenation'))).toBe(false);
    expect(result).toMatchObject(
      await inspectSelectedFiles({ rootDir, paths: ['entry.ts'], contextPaths: ['lib.ts'] }),
    );
  });

  it('отпечаток зависит от выбранного контекста и не меняется при правке постороннего файла', async () => {
    const { rootDir } = project({
      'entry.ts': 'export const entry = 1;',
      'lib.ts': 'lib',
      'other.ts': 'other',
    });
    const options = { rootDir, paths: ['entry.ts'], contextPaths: ['lib.ts'] };
    const before = await inspectSelectedFiles(options);
    expect(before.fingerprints['lib.ts']).toBe(createHash('sha256').update('lib').digest('hex'));
    writeFileSync(join(rootDir, 'other.ts'), 'changed');
    expect(await inspectSelectedFiles(options)).toEqual(before);
    writeFileSync(join(rootDir, 'lib.ts'), 'updated');
    expect((await inspectSelectedFiles(options)).fingerprints['lib.ts']).not.toBe(
      before.fingerprints['lib.ts'],
    );
  });

  it('отклоняет обход корня, секреты и ссылки на соседний проект до вызова модели', async () => {
    const { rootDir } = project({ 'entry.ts': 'export const entry = 1;', '.env': 'secret' });
    const outside = project({ 'outside.ts': 'outside' });
    symlinkSync(outside.rootDir, join(rootDir, 'linked'), 'junction');
    for (const path of ['../entry.ts', '.env', 'linked/outside.ts']) {
      await expect(inspectSelectedFiles({ rootDir, paths: [path] })).rejects.toThrow();
    }
  });

  it('сигнал отмены прерывает автора и не запускает следующие фазы', async () => {
    const { rootDir } = project({ 'entry.ts': 'export const entry = 1;' });
    const controller = new AbortController();
    let started!: () => void;
    const pending = new Promise<void>((resolveStarted) => {
      started = resolveStarted;
    });
    const roles: AuthorRole[] = [];
    const provider: Provider = {
      complete: (request) => {
        roles.push(request.role);
        expect(request.signal).toBe(controller.signal);
        started();
        return new Promise((_resolve, reject) =>
          request.signal!.addEventListener(
            'abort',
            () => reject(new DOMException('stop', 'AbortError')),
            { once: true },
          ),
        );
      },
    };
    const work = analyseSelectedFiles({
      rootDir,
      paths: ['entry.ts'],
      provider,
      signal: controller.signal,
    });
    await pending;
    controller.abort();
    await expect(work).rejects.toMatchObject({ name: 'AbortError' });
    expect(roles).toEqual([AuthorRole.Engineer]);
  });

  it('пауза перед автором останавливает новые вызовы, а stop прерывает ожидание', async () => {
    const { rootDir } = project({ 'entry.ts': 'export const entry = 1;' });
    const controller = new AbortController();
    const llm = client();
    let atCheckpoint!: () => void;
    const checkpointEntered = new Promise<void>((done) => {
      atCheckpoint = done;
    });
    const work = analyseSelectedFiles({
      rootDir,
      paths: ['entry.ts'],
      provider: llm.provider,
      signal: controller.signal,
      checkpoint: () => {
        atCheckpoint();
        return new Promise<void>(() => {});
      },
    });
    await checkpointEntered;
    expect(llm.requests).toHaveLength(0);
    controller.abort();
    await expect(work).rejects.toMatchObject({ name: 'AbortError' });
  });
});
