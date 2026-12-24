import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthorRole, FAST_AUTHORS, loadConfig } from '../config';
import { generate } from '../index';
import type { Provider } from '../llm/provider';
import { createInMemoryCache } from '../system/io/fsCache';
import { createInMemoryOutputSink } from '../system/io/fsOutputSink';
import { createInMemoryStorage } from '../system/io/fsStorage';
import { stubFromShape } from '../system/io/json';
import { conduct } from '../system/orchestration/conductor';
import { inspectGeneration } from '../system/orchestration/generation';
import { makeProject } from './fixture';

vi.mock('../system/io/logger', () => ({
  configureLogger: vi.fn(),
  output: vi.fn(),
  configureProgress: vi.fn(),
  endPhases: vi.fn(),
  info: vi.fn(),
  itemDone: vi.fn(),
  itemFailed: vi.fn(),
  itemStarted: vi.fn(),
  phase: vi.fn(),
  setUnits: vi.fn(),
  step: vi.fn(),
  warn: vi.fn(),
}));

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function project() {
  const fixture = makeProject({
    'src/value.ts': 'export const value = 1;',
    'src/main.ts': "import { value } from './value';\nexport const main = value;",
    'unknown.widget': 'An otherwise unclassified file',
  });
  cleanups.push(fixture.cleanup);
  return fixture;
}

function provider(fail?: AuthorRole): { provider: Provider; roles: AuthorRole[] } {
  const roles: AuthorRole[] = [];
  return {
    roles,
    provider: {
      async complete(request) {
        roles.push(request.role);
        if (request.role === fail) throw new Error('test provider failure');
        let value = stubFromShape(request.shape, request.role);
        if (request.role === AuthorRole.Vocabulary) {
          value = {
            confirmed: [],
            capabilities: [{ name: 'Числовые значения', rationale: 'объявления', aliases: [] }],
            dropped: [],
          };
        }
        if (request.role === AuthorRole.AnatomyRoles) {
          const name = request.label?.includes('value.ts') ? 'value' : 'main';
          value = {
            nodes: [
              {
                name,
                detail: 'передаёт значение',
                tags: [],
                capabilities: ['Числовые значения'],
                label: 'значение',
              },
            ],
          };
        }
        return {
          text: request.shape.kind === 'string' ? String(value) : JSON.stringify(value),
          model: 'test',
          finishReason: 'stop',
        };
      },
    },
  };
}

function ports() {
  return {
    output: createInMemoryOutputSink(),
    cache: createInMemoryCache(),
    storage: createInMemoryStorage(),
  };
}

describe('режим подготовки документации', () => {
  it('fast не обходит отказ настройки через другие транспорты программного запуска', async () => {
    const { rootDir } = project();
    const complete = vi.fn().mockRejectedValue(new Error('Локальная модель недоступна'));
    const other = { complete: vi.fn() };
    await expect(
      generate({
        targetDir: rootDir,
        help: false,
        overrides: { mode: 'fast' },
        settings: { customLlm: { complete }, models: { fast: 'local' } },
        provider: other,
        ports: { ...ports(), llm: other },
      }),
    ).rejects.toThrow('Локальная модель недоступна');
    expect(complete).toHaveBeenCalledTimes(1);
    expect(complete.mock.calls[0]?.[0]).toMatchObject({
      model: 'local',
      role: AuthorRole.Classifier,
    });
    expect(other.complete).not.toHaveBeenCalled();
  });

  it('по умолчанию остаётся полным, быстрый задаётся только для одного прогона', () => {
    expect(loadConfig().mode).toBe('full');
    expect(loadConfig({ mode: 'fast' }).mode).toBe('fast');
    expect(loadConfig().mode).toBe('full');
  });

  it('быстрый прогон вызывает только шесть разрешённых авторов и публикует источники', async () => {
    const { rootDir } = project();
    const client = provider();
    const adapters = ports();
    const result = await conduct(
      rootDir,
      {
        ...loadConfig({ mode: 'fast', useCache: false }),
        provider: client.provider,
      },
      adapters,
    );

    expect(new Set(client.roles)).toEqual(new Set(FAST_AUTHORS));
    const document = JSON.parse(adapters.output.documentation!.content);
    expect(Object.keys(document.pages).sort()).toEqual([
      'src/main.ts',
      'src/value.ts',
      'unknown.widget',
    ]);
    expect(document.pages['src/value.ts'].claims[0].evidence).toEqual([
      { relPath: 'src/value.ts', fromLine: 1, toLine: 1 },
    ]);
    expect(document.generation).toEqual(result.generation);
    expect(result.generation).toMatchObject({
      mode: 'fast',
      complete: true,
      dryRun: false,
      customProvider: true,
    });
    expect(result.generation).toMatchObject(await inspectGeneration(rootDir));
  });

  it('полный прогон сохраняет Инженера, Синтетика, словарь и Анатома с Аналитиком роли', async () => {
    const { rootDir } = project();
    const client = provider();
    const result = await conduct(
      rootDir,
      {
        ...loadConfig({ mode: 'full', useCache: false }),
        provider: client.provider,
      },
      ports(),
    );

    expect(client.roles).toContain(AuthorRole.Engineer);
    expect(client.roles).toContain(AuthorRole.Vocabulary);
    expect(client.roles).toContain(AuthorRole.AnatomyRoles);
    expect(client.roles).toContain(AuthorRole.Synthesist);
    expect(result.generation.mode).toBe('full');
  });

  it('помечает публикацию частичной после мягкого отказа этапа', async () => {
    const { rootDir } = project();
    const client = provider(AuthorRole.Epistemologist);
    const result = await conduct(
      rootDir,
      {
        ...loadConfig({ mode: 'fast', useCache: false }),
        provider: client.provider,
      },
      ports(),
    );
    expect(result.generation.complete).toBe(false);
  });

  it('dry-прогон нельзя принять за готовый анализ реальной модели', async () => {
    const { rootDir } = project();
    const result = await conduct(rootDir, loadConfig({ mode: 'fast', dryRun: true }), ports());
    expect(result.generation).toMatchObject({ dryRun: true, customProvider: false });
  });

  it('реальный прогон не переиспользует из общего кэша заглушки dry-прогона', async () => {
    const { rootDir } = project();
    const adapters = ports();
    await conduct(rootDir, loadConfig({ mode: 'fast', dryRun: true }), adapters);
    const client = provider();
    await conduct(
      rootDir,
      { ...loadConfig({ mode: 'fast' }), provider: client.provider },
      adapters,
    );
    expect(new Set(client.roles)).toEqual(new Set(FAST_AUTHORS));
  });
});

describe('идентичность готового анализа', () => {
  it('замечает изменение содержимого, добавление и удаление файла', async () => {
    const { rootDir } = project();
    const initial = await inspectGeneration(rootDir);
    writeFileSync(join(rootDir, 'src/value.ts'), 'export const value = 2;');
    const changed = await inspectGeneration(rootDir);
    expect(changed.sourceFingerprint).not.toBe(initial.sourceFingerprint);
    writeFileSync(join(rootDir, 'src/new.ts'), 'export const extra = 3;');
    const added = await inspectGeneration(rootDir);
    expect(added.sourceFingerprint).not.toBe(changed.sourceFingerprint);
    rmSync(join(rootDir, 'src/new.ts'));
    expect(await inspectGeneration(rootDir)).toEqual(changed);
  });

  it('игнорирует собственные результаты, но различает модели и настройки анализа', async () => {
    const { rootDir } = project();
    const initial = await inspectGeneration(rootDir);
    mkdirSync(join(rootDir, '.cognidoc'), { recursive: true });
    writeFileSync(join(rootDir, '.cognidoc', 'trace.json'), '{}');
    expect(await inspectGeneration(rootDir)).toEqual(initial);
    const otherModel = await inspectGeneration(rootDir, { models: { heavy: 'other-model' } });
    expect(otherModel.sourceFingerprint).toBe(initial.sourceFingerprint);
    expect(otherModel.configFingerprint).not.toBe(initial.configFingerprint);
  });
});
