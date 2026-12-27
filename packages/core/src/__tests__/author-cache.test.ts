import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { consult, consultProse } from '../authors/types';
import { AuthorRole, loadConfig } from '../config';
import { generate } from '../index';
import { createAuthorCache, providerCacheKey } from '../system/io/cache';
import { createInMemoryCache } from '../system/io/fsCache';
import { createInMemoryOutputSink } from '../system/io/fsOutputSink';
import { createInMemoryStorage } from '../system/io/fsStorage';
import { S } from '../system/io/json';
import { openRun } from '../system/orchestration/run/context';
import { makeProject } from './fixture';

vi.mock('../system/io/logger', async (original) => ({
  ...(await original<object>()),
  configureProgress: vi.fn(),
  endPhases: vi.fn(),
  output: vi.fn(),
  info: vi.fn(),
  phase: vi.fn(),
  step: vi.fn(),
}));

const models = { fast: 'test' };
const result = (text: string) => ({ text, model: 'test', finishReason: 'stop' });

describe('кэш ответов авторов', () => {
  it.each(['llm', 'customLlm'] as const)(
    'после сбоя %s переиспользует успешный ответ с диска и перечитывает изменённый запрос',
    async (port) => {
      const { rootDir, cleanup } = makeProject({ 'unknown.widget': 'old' });
      const run = async (nodeResearchKey?: string, useCache = true) => {
        const calls: string[] = [];
        const attempt = generate({
          targetDir: rootDir,
          help: false,
          overrides: { mode: 'fast', nodeGraph: false, useCache },
          ports: { output: createInMemoryOutputSink(), storage: createInMemoryStorage() },
          settings: {
            models,
            responseFormat: 'json',
            [port]: {
              nodeResearchKey,
              async complete({ role }: { role?: string }) {
                if (!role) throw new Error('не задана роль');
                calls.push(role);
                if (role === 'classifier') return result('{"classifications":[]}');
                throw new Error('сбой после классификации');
              },
            },
          },
        });
        await expect(attempt).rejects.toThrow('сбой после классификации');
        return calls;
      };
      try {
        const cold = ['classifier', 'architect'];
        expect(await run('one')).toEqual(cold);
        expect(await run('one')).toEqual(['architect']);
        for (const key of ['two', undefined, undefined, '   ']) {
          expect(await run(key)).toEqual(cold);
        }
        expect(await run('one', false)).toEqual(cold);
        writeFileSync(join(rootDir, 'unknown.widget'), 'new');
        expect(await run('one')).toEqual(cold);
      } finally {
        cleanup();
      }
    },
  );

  it('разделяет порты и версии в общем кэше для JSON и Markdown', async () => {
    const { rootDir, cleanup } = makeProject({ 'app.ts': 'export const app = 1' });
    const cache = createInMemoryCache();
    const spec = {
      role: AuthorRole.Writer,
      promptVersion: 'test',
      system: 'Инструкция',
      buildPrompt: (input: string) => input,
    };
    const run = async (port: 'llm' | 'customLlm', nodeResearchKey: string, dryRun = false) => {
      const complete = vi.fn(async ({ json }: { json?: boolean }) =>
        result(json ? '{"name":"Автор"}' : 'Текст'),
      );
      const ctx = await openRun(
        rootDir,
        loadConfig({ dryRun }, { models, responseFormat: 'json' }),
        {
          cache,
          output: createInMemoryOutputSink(),
          storage: createInMemoryStorage(),
          [port]: { nodeResearchKey, complete },
        },
      );
      await consult(ctx.author, { ...spec, shape: S.object({ name: S.string() }) }, 'тема');
      await consultProse(ctx.author, spec, 'тема');
      return ctx.budget.snapshot();
    };
    try {
      await run('llm', 'same', true);
      expect(await run('llm', 'same')).toMatchObject({ calls: 2, cacheHits: 0 });
      expect(await run('llm', 'same')).toMatchObject({ calls: 0, cacheHits: 2 });
      expect(await run('customLlm', 'same')).toMatchObject({ calls: 2, cacheHits: 0 });
      expect(await run('customLlm', 'other')).toMatchObject({ calls: 2, cacheHits: 0 });
      expect(await run('customLlm', 'same')).toMatchObject({ calls: 0, cacheHits: 2 });
      expect(await run('llm', '')).toMatchObject({ calls: 2, cacheHits: 0 });
      expect(cache.entries.size).toBe(8);
    } finally {
      cleanup();
    }
  });

  it('не берёт ключ резервного порта и изолирует объекты программного провайдера', () => {
    const llm = { complete: vi.fn() };
    const customLlm = { complete: vi.fn(), nodeResearchKey: 'stable' };
    expect(providerCacheKey({ llm, customLlm })).toBeUndefined();
    const cache = createInMemoryCache();
    const key = (provider: typeof llm) =>
      createAuthorCache('.', { ...loadConfig(), provider }, { cache }).key('writer', 'v1', {});
    expect(key(llm)).toBe(key(llm));
    expect(key({ ...llm })).not.toBe(key(llm));
  });
});
