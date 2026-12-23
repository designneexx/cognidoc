import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { findConfigFile, loadProjectConfig } from '../index';
import { loadInNode, projectWith } from './subprocess';

/**
 * Загрузка конфигурации в каждом поддерживаемом формате.
 *
 * Проверяется не синтаксис файлов, а обещание: конфиг — часть проекта,
 * которую пишут руками, и TypeScript в ней обязан работать без отдельного
 * шага сборки. Поэтому каждый формат проверяется запуском, а не чтением.
 */

const dirs: string[] = [];

function project(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'cognidoc-config-test-'));
  dirs.push(dir);

  for (const [name, content] of Object.entries(files)) {
    const full = join(dir, name);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, content, 'utf-8');
  }

  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('загрузка форматов', () => {
  it('читает .js с экспортом по умолчанию', async () => {
    const dir = project({
      'cognidoc.config.js': 'export default { core: { models: { fast: "js-fast" } } };',
      'package.json': JSON.stringify({ type: 'module' }),
    });

    const { settings, path } = await loadProjectConfig({ start: dir });

    expect(path).toBe(join(dir, 'cognidoc.config.js'));
    expect(settings.core?.models?.fast).toBe('js-fast');
  });

  it('читает .mjs', async () => {
    const dir = project({
      'cognidoc.config.mjs': 'export default { core: { concurrency: 7 } };',
    });

    const { settings } = await loadProjectConfig({ start: dir });

    expect(settings.core?.concurrency).toBe(7);
  });

  it('читает .cjs через module.exports', async () => {
    const dir = project({
      'cognidoc.config.cjs': 'module.exports = { rag: { models: { answer: "cjs-answer" } } };',
    });

    const { settings } = await loadProjectConfig({ start: dir });

    expect(settings.rag?.models?.answer).toBe('cjs-answer');
  });

  it('собирает .ts без предварительной сборки пользователем', async () => {
    const dir = project({
      'cognidoc.config.ts': [
        'type Settings = { core: { models: { fast: string } } };',
        'const settings: Settings = { core: { models: { fast: "ts-fast" } } };',
        'export default settings;',
      ].join('\n'),
    });

    const { settings } = await loadProjectConfig({ start: dir });

    expect(settings.core?.models?.fast).toBe('ts-fast');
  });

  it('собирает .mts', async () => {
    const dir = project({
      'cognidoc.config.mts': 'export default { rag: { maxPages: 3 } };',
    });

    const { settings } = await loadProjectConfig({ start: dir });

    expect(settings.rag?.maxPages).toBe(3);
  });

  it('при сборке .mts сохраняет пакеты проекта и путь к соседнему файлу', () => {
    const { dir, cleanup } = projectWith({
      'node_modules/example/package.json': JSON.stringify({ exports: { import: './index.mjs' } }),
      'node_modules/example/index.mjs': 'export const pages = 4;',
      'count.txt': '2',
      'cognidoc.config.mts': [
        'import { pages } from "example";',
        'import { readFileSync } from "node:fs";',
        // enum заставляет Node со strip-only пройти через сборку esbuild.
        'enum Extra { size = 1 }',
        'const extra = Number(readFileSync(new URL("./count.txt", import.meta.url)));',
        'export default { rag: { maxPages: pages + extra + Extra.size } };',
      ].join('\n'),
    });
    try {
      expect(loadInNode(dir)).toMatchObject({ ok: true, settings: { rag: { maxPages: 7 } } });
    } finally {
      cleanup();
    }
  }, 60_000);

  it('собирает .cts как CommonJS', () => {
    /**
     * `export =` — синтаксис, которого нет в strip-only режиме Node, поэтому
     * файл обязан уйти в сборку. Проверяется в настоящем процессе: vitest
     * подменяет `import()` и собственный загрузчик не задействовал бы.
     */
    const { dir, cleanup } = projectWith({
      'node_modules/example/package.json': JSON.stringify({ exports: { require: './index.cjs' } }),
      'node_modules/example/index.cjs': 'exports.retries = 5;',
      'cognidoc.config.cts': [
        'import { retries } from "example";',
        'export = { core: { maxRetries: retries } };',
      ].join('\n'),
    });

    try {
      const result = loadInNode(dir);

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.settings).toEqual({ core: { maxRetries: 5 } });
    } finally {
      cleanup();
    }
    // Сборка esbuild в отдельном процессе: дефолтных пяти секунд не хватает.
  }, 60_000);

  it('вызывает функцию-фабрику с каталогом проекта', async () => {
    const dir = project({
      'cognidoc.config.ts': [
        'export default (context: { projectDir: string }) => ({',
        '  projectDir: context.projectDir,',
        '});',
      ].join('\n'),
    });

    const { settings } = await loadProjectConfig({ start: dir });

    expect(settings.projectDir).toBe(dir);
  });

  it('пустой объект — валидный конфиг', async () => {
    const dir = project({ 'cognidoc.config.mjs': 'export default {};' });

    const { settings } = await loadProjectConfig({ start: dir });

    expect(settings).toEqual({});
  });
});

describe('поиск файла', () => {
  it('находит конфиг вверх по дереву от вложенного каталога', async () => {
    const dir = project({
      'cognidoc.config.mjs': 'export default {};',
      'src/deep/.keep': '',
    });

    const found = findConfigFile(join(dir, 'src', 'deep'));

    expect(found).toBe(join(dir, 'cognidoc.config.mjs'));
  });

  it('без конфига не падает и поиск возвращает undefined', async () => {
    const dir = project({ 'readme.md': '# пусто' });

    expect(findConfigFile(dir)).toBeUndefined();
    await expect(loadProjectConfig({ start: dir })).resolves.toEqual({
      path: undefined,
      settings: {},
    });
  });

  it('явный путь важнее поиска', async () => {
    const dir = project({
      'cognidoc.config.mjs': 'export default { core: { concurrency: 2 } };',
      'other/custom.mjs': 'export default { core: { concurrency: 9 } };',
    });

    const { settings, path } = await loadProjectConfig({
      explicit: join(dir, 'other', 'custom.mjs'),
      start: dir,
    });

    expect(path).toBe(join(dir, 'other', 'custom.mjs'));
    expect(settings.core?.concurrency).toBe(9);
  });

  it('несуществующий явный путь — понятная ошибка', async () => {
    const dir = project({});

    await expect(
      loadProjectConfig({ explicit: join(dir, 'nope.mjs'), start: dir }),
    ).rejects.toThrow('Файл конфигурации не найден');
  });

  it('.ts выигрывает у .js рядом', async () => {
    const dir = project({
      'cognidoc.config.ts': 'export default { core: { concurrency: 4 } };',
      'cognidoc.config.js': 'export default { core: { concurrency: 6 } };',
    });

    const { settings } = await loadProjectConfig({ start: dir });

    expect(settings.core?.concurrency).toBe(4);
  });
});

describe('относительный projectDir', () => {
  it('считается от каталога конфига, а не от cwd', async () => {
    const dir = project({
      'tools/cognidoc.config.mjs': 'export default { projectDir: "../app" };',
      'app/.keep': '',
    });

    const { settings } = await loadProjectConfig({ start: join(dir, 'tools') });

    expect(settings.projectDir).toBe(join(dir, 'app'));
  });
});
