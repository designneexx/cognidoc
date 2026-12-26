import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadProjectConfig } from '../index';
import { loadInNode, projectWith } from './subprocess';

/**
 * Валидация и сообщения об ошибках.
 *
 * Опечатка в конфиге — самая вероятная беда: файл пишут руками, ключей много.
 * Поэтому проверяется не только отказ, но и то, что в тексте есть путь
 * до поля: сообщение «Invalid input» на весь файл отправляет искать причину
 * перебором.
 */

const dirs: string[] = [];

function withConfig(name: string, text: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'cognidoc-config-validation-'));
  dirs.push(dir);
  writeFileSync(join(dir, name), text, 'utf-8');

  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('валидация', () => {
  it('принимает общий бюджет и точные профили моделей, отклоняет неверный запас', async () => {
    const budget = {
      requestTokens: 64_000,
      maxOutputTokens: 16_000,
      safetyMargin: 0.1,
      adaptive: true,
      models: { 'small-model': { contextTokens: 32_000, requestTokens: 28_000 } },
    };
    const dir = withConfig(
      'cognidoc.config.mjs',
      'export default ' + JSON.stringify({ core: { budget }, rag: { budget } }),
    );
    const { settings } = await loadProjectConfig({ start: dir });
    expect(settings.core?.budget).toEqual(budget);
    expect(settings.rag?.budget).toEqual(budget);

    const invalid = withConfig(
      'cognidoc.config.mjs',
      'export default ' + JSON.stringify({ core: { budget: { safetyMargin: 0.75 } } }),
    );
    await expect(loadProjectConfig({ start: invalid })).rejects.toThrow('core.budget.safetyMargin');
  });

  it('принимает явное включение узлового режима и проверяет его параметры', async () => {
    const nodeGraph = {
      enabled: true,
      projectId: 'app',
      maxDepth: 0,
      maxIterations: 2,
      documentAll: false,
      retainStructure: true,
      projects: [{ projectId: 'api', contracts: ['api.yaml'] }],
    };
    const dir = withConfig(
      'cognidoc.config.mjs',
      'export default ' + JSON.stringify({ core: { nodeGraph } }),
    );
    expect((await loadProjectConfig({ start: dir })).settings.core?.nodeGraph).toEqual(nodeGraph);
    for (const value of [{ enabled: 'yes' }, { maxDepth: -1 }, { projects: [{ projectId: '' }] }]) {
      const invalid = withConfig(
        'cognidoc.config.mjs',
        'export default ' + JSON.stringify({ core: { nodeGraph: value } }),
      );
      await expect(loadProjectConfig({ start: invalid })).rejects.toThrow('nodeGraph');
    }
  });
  it('принимает лексический режим базы и отклоняет опечатки в нём', async () => {
    const dir = withConfig(
      'cognidoc.config.mjs',
      "export default { rag: { database: { searchMode: 'lexical' } } };",
    );
    expect((await loadProjectConfig({ start: dir })).settings.rag?.database?.searchMode).toBe(
      'lexical',
    );
    const invalid = withConfig(
      'cognidoc.config.mjs',
      "export default { rag: { database: { searchMode: 'lexcial' } } };",
    );
    await expect(loadProjectConfig({ start: invalid })).rejects.toThrow('rag.database.searchMode');
  });
  it('отвергает неизвестный ключ и называет путь до него', async () => {
    const dir = withConfig('cognidoc.config.mjs', 'export default { core: { concurrancy: 4 } };');

    const error = await loadProjectConfig({ start: dir }).catch((reason: Error) => reason);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('core');
    expect((error as Error).message).toMatch(/проверку/);
    expect((error as Error).message).toContain('cognidoc.config.mjs');
  });

  it('отвергает отрицательную конкурентность', async () => {
    const dir = withConfig('cognidoc.config.mjs', 'export default { core: { concurrency: -2 } };');

    await expect(loadProjectConfig({ start: dir })).rejects.toThrow('core.concurrency');
  });

  it.each(['json', 'xtxt'])('сохраняет явно выбранный формат ответа %s', async (responseFormat) => {
    const dir = withConfig(
      'cognidoc.config.mjs',
      `export default { core: { responseFormat: '${responseFormat}', maxRetries: 3 } };`,
    );
    const { settings } = await loadProjectConfig({ start: dir });
    expect(settings.core).toEqual({ responseFormat, maxRetries: 3 });
  });

  it('отвергает неподдерживаемый формат с указанием поля', async () => {
    const dir = withConfig(
      'cognidoc.config.mjs',
      "export default { core: { responseFormat: 'markdown' } };",
    );
    await expect(loadProjectConfig({ start: dir })).rejects.toThrow('core.responseFormat');
  });

  it('отвергает провайдера без нужного метода', async () => {
    const dir = withConfig(
      'cognidoc.config.mjs',
      'export default { rag: { provider: { complete2: () => {} } } };',
    );

    await expect(loadProjectConfig({ start: dir })).rejects.toThrow('rag.provider');
  });

  it('отвергает эмбеддинг без модели или размерности', async () => {
    const dir = withConfig(
      'cognidoc.config.mjs',
      'export default { rag: { embedding: { embed: async () => [] } } };',
    );

    await expect(loadProjectConfig({ start: dir })).rejects.toThrow('rag.embedding');
  });

  it('принимает провайдера с нужными методами', async () => {
    const dir = withConfig(
      'cognidoc.config.mjs',
      [
        'export default {',
        '  rag: {',
        '    provider: { complete: async () => ({ text: "ok" }) },',
        '    embedding: { model: "m", dimensions: 8, embed: async () => [[0]] },',
        '  },',
        '};',
      ].join('\n'),
    );

    const { settings } = await loadProjectConfig({ start: dir });

    expect(typeof settings.rag?.provider?.complete).toBe('function');
    expect(settings.rag?.embedding?.dimensions).toBe(8);
  });

  it('ошибка сборки TypeScript указывает на файл и строку', () => {
    /**
     * Через подпроцесс: vitest подменяет `import()`, и TypeScript разбирал бы
     * его трансформер, а не наш загрузчик. Проверяется настоящий Node.
     */
    const { dir, cleanup } = projectWith({
      'cognidoc.config.ts': 'const broken: = 1;\nexport default {};',
    });

    try {
      const result = loadInNode(dir);

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.message).toContain('Не удалось собрать');
      expect(result.message).toContain('cognidoc.config.ts');
      expect(result.message).toMatch(/строк/i);
    } finally {
      cleanup();
    }
    // Сборка esbuild в отдельном процессе: дефолтных пяти секунд не хватает.
  }, 60_000);

  it('ошибка внутри конфига не выдаётся за ошибку загрузчика', async () => {
    const dir = withConfig('cognidoc.config.mjs', 'throw new Error("сломался нарочно");');

    const error = await loadProjectConfig({ start: dir }).catch((reason: Error) => reason);

    expect((error as Error).message).toContain('Не удалось загрузить конфигурацию');
    expect((error as Error).message).toContain('сломался нарочно');
  });
});
