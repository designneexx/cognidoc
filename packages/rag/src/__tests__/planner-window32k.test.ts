import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { contextInputTokens, estimateContextMessagesTokens } from '@cognidoc/contracts';
import { describe, expect, it } from 'vitest';
import { loadRagConfig } from '../config';
import type { CorpusPage } from '../corpus/types';
import type { CompleteParams, Llm } from '../llm';
import { buildPlan } from '../planner/plan';

function page(path: string): CorpusPage {
  return {
    path,
    title: path,
    kind: 'page',
    summary: 'Документированный модуль проекта и его публичные функции. '.repeat(20),
    brief: 'Модуль',
    text: 'Описание проверяемого файла',
    nodes: [],
    capabilities: [],
  };
}

describe('планировщик с окном 32K', () => {
  it('читает крупный файл частями при большом каталоге, сохраняя хвост для patch', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cognidoc-plan32k-'));
    const path = 'src/example.ts';
    const source = [
      '// FIRST_SOURCE_MARKER',
      ...Array.from(
        { length: 900 },
        (_, i) => `// ${i}: Проверенный контекст и ограничения модуля.`,
      ),
      'export const TAIL_TARGET = false;',
    ].join('\n');
    await mkdir(join(root, 'src'));
    await writeFile(join(root, path), source);
    const calls: CompleteParams[] = [];
    const config = loadRagConfig({ contextTokens: 32_768, contextCharBudget: 1_000_000 });
    const verify = (params: CompleteParams) => {
      calls.push(params);
      expect(estimateContextMessagesTokens(params.messages)).toBeLessThanOrEqual(
        contextInputTokens(32_768, params.maxTokens),
      );
    };
    const llm: Llm = {
      async complete(params) {
        verify(params);
        return JSON.stringify({ edit: [path], read: [], missing: [] });
      },
      async completeFull(params) {
        return { text: await this.complete(params), stop: 'stop' };
      },
      async stream(params, emit) {
        verify(params);
        const content = params.messages.map((message) => message.content).join('\n');
        const text = params.json
          ? JSON.stringify({
              summary: 'Включаю TAIL_TARGET',
              steps: [{ order: 1, file: path, title: 'Флаг', action: 'Включить TAIL_TARGET' }],
              operations: content.includes('export const TAIL_TARGET = false;')
                ? [
                    {
                      op: 'patch',
                      path,
                      find: 'TAIL_TARGET = false',
                      replace: 'TAIL_TARGET = true',
                    },
                  ]
                : [],
            })
          : 'Флаг включён. Проверены исходники; тесты не запускались.';
        emit(text);
        return { text, stop: 'stop' };
      },
    };
    try {
      const pages = [page(path), ...Array.from({ length: 200 }, (_, i) => page(`src/file${i}.ts`))];
      const result = await buildPlan({
        task: `В ${path} включи флаг TAIL_TARGET.`,
        projectDir: root,
        source: { pages, lines: () => [], slice: () => '' },
        inventory: pages.map((item) => `${item.path}: ${item.summary}`).join('\n'),
        llm,
        config,
      });
      expect(result.instructions.operations).toContainEqual(
        expect.objectContaining({ op: 'patch', path, replace: 'TAIL_TARGET = true' }),
      );
      const requests = calls.map((call) =>
        call.messages.map((message) => message.content).join('\n'),
      );
      expect(requests.some((text) => text.includes('// FIRST_SOURCE_MARKER'))).toBe(true);
      expect(requests.some((text) => text.includes('export const TAIL_TARGET = false;'))).toBe(
        true,
      );
      expect(calls.filter((call) => call.json)).toHaveLength(calls.length - 1);
      expect(calls.length).toBeGreaterThan(3);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
