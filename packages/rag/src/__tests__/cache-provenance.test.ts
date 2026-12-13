import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createResearchControl } from '../chat/control';
import type { RawDocumentation } from '../corpus/types';
import { createMemoryResearchStore } from '../index-store/research-store';
import { createFileResearch } from '../research/cache';

const core = vi.hoisted(() => ({ inspect: vi.fn(), analyse: vi.fn() }));
vi.mock('@cognidoc/core', () => ({
  inspectSelectedFiles: core.inspect,
  analyseSelectedFiles: core.analyse,
}));

type Selection = { rootDir: string; paths: string[]; contextPaths?: string[] };
const roots: string[] = [];
const fingerprint = (text: string): string => createHash('sha256').update(text).digest('hex');
const settings = { configFingerprint: 'same-config', rulesVersion: 'same-rules' };

beforeEach(() => {
  core.inspect.mockReset();
  core.analyse.mockReset();
  core.inspect.mockImplementation(async (selection: Selection) => ({
    ...settings,
    fingerprints: Object.fromEntries(
      await Promise.all(
        [...new Set([...selection.paths, ...(selection.contextPaths ?? [])])].map(async (path) => [
          path,
          fingerprint(await readFile(join(selection.rootDir, path), 'utf8')),
        ]),
      ),
    ),
  }));
  core.analyse.mockImplementation(async (selection: Selection) => ({
    ...(await core.inspect(selection)),
    complete: true,
    failures: [],
    pages: Object.fromEntries(
      selection.paths.map((path) => [
        path,
        {
          relPath: path,
          purpose: 'Проверенный адресный анализ',
          nodes: [],
          claims: [],
        },
      ]),
    ),
  }));
});

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const rootDir = mkdtempSync(join(tmpdir(), 'cognidoc-provenance-'));
  roots.push(rootDir);
  writeFileSync(join(rootDir, 'entry.ts'), 'export const entry = 1;');
  writeFileSync(join(rootDir, 'dependency.ts'), 'export const dependency = 2;');
  writeFileSync(join(rootDir, 'global.ts'), 'global behavior changed');
  const initial: RawDocumentation = {
    project: 'fixture',
    generation: {
      mode: 'full',
      complete: true,
      dryRun: false,
      customProvider: false,
      sourceFingerprint: 'old-global-generation',
      ...settings,
      fileFingerprints: {
        'entry.ts': fingerprint('export const entry = 1;'),
        'dependency.ts': fingerprint('export const dependency = 2;'),
        'global.ts': fingerprint('old global behavior'),
      },
    },
    pages: {
      'entry.ts': {
        relPath: 'entry.ts',
        purpose: 'Старая проза на основе глобального анализа',
        dependsOn: [{ relPath: 'dependency.ts', purpose: 'dependency' }],
      },
    },
  };
  return { rootDir, initial, store: createMemoryResearchStore(), settings: {} };
}

describe('provenance сохранённого анализа файла', () => {
  it('не принимает глобальную прозу за актуальную по хешам файла и прямых импортов', async () => {
    const options = fixture();
    const research = createFileResearch(options);
    const result = await research('entry.ts', true, ['dependency.ts'], createResearchControl());
    expect(result.page.purpose).toBe('Проверенный адресный анализ');
    expect(result.reused).toBe(false);
    expect(core.analyse).toHaveBeenCalledTimes(1);
    expect(core.analyse).toHaveBeenCalledWith(
      expect.objectContaining({
        paths: ['entry.ts'],
        contextPaths: ['dependency.ts'],
      }),
    );
    for (const [selection] of core.inspect.mock.calls as [Selection][]) {
      expect([...selection.paths, ...(selection.contextPaths ?? [])]).not.toContain('global.ts');
    }
  });

  it('переиспользует проверенный адресный анализ после создания нового сервиса', async () => {
    const options = fixture();
    await createFileResearch(options)('entry.ts', true, ['dependency.ts'], createResearchControl());
    const reused = await createFileResearch(options)(
      'entry.ts',
      true,
      ['dependency.ts'],
      createResearchControl(),
    );
    expect(reused.reused).toBe(true);
    expect(core.analyse).toHaveBeenCalledTimes(1);
    writeFileSync(join(options.rootDir, 'dependency.ts'), 'export const dependency = 3;');
    const updated = await createFileResearch(options)(
      'entry.ts',
      true,
      ['dependency.ts'],
      createResearchControl(),
    );
    expect(updated.reused).toBe(false);
    expect(core.analyse).toHaveBeenCalledTimes(2);
  });

  it('простой вопрос о манифесте обходится без авторского анализа', async () => {
    const options = fixture();
    writeFileSync(
      join(options.rootDir, 'package.json'),
      '{"name":"one-package","description":"Selected package"}',
    );
    const result = await createFileResearch(options)(
      'package.json',
      false,
      [],
      createResearchControl(),
    );
    expect(result.page.title).toBe('one-package');
    expect(result.page.purpose).toBe('Selected package');
    expect(core.analyse).not.toHaveBeenCalled();
    for (const [selection] of core.inspect.mock.calls as [Selection][]) {
      expect(selection.paths).toEqual(['package.json']);
      expect(selection.contextPaths ?? []).toEqual([]);
    }
  });
});
