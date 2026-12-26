import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { contextInputTokens, estimateContextMessagesTokens } from '@cognidoc/contracts';
import { describe, expect, it } from 'vitest';
import { loadRagConfig } from '../config';
import type { CorpusPage } from '../corpus/types';
import type { CompleteParams, Llm } from '../llm';
import { splitSource } from '../planner/fragments';
import { buildPlan } from '../planner/plan';
import { renderMaterial } from '../planner/render';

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
  it('сокращает фрагменты при выходе 512 и сохраняет хвост при окнах 8K–32K', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cognidoc-plan-budget-'));
    const path = 'src/data.ts';
    const target = 'export const ENABLED = false;';
    const body = [
      ...Array.from({ length: 900 }, (_, i) => `export const value${i} = ${i};`),
      target,
    ].join('\n');
    const run = async (requestTokens: number, maxOutputTokens: number, planMaxFragments = 28) => {
      const calls: CompleteParams[] = [];
      const llm: Llm = {
        async complete() {
          return JSON.stringify({ edit: [path] });
        },
        async completeFull(params) {
          calls.push(params);
          return { text: await this.complete(params), stop: 'stop' };
        },
        async stream(params, emit) {
          calls.push(params);
          const text = params.json
            ? JSON.stringify({
                summary: 'Изменение флага',
                steps: [{ order: 1, file: path, title: 'Флаг', action: 'Включить флаг' }],
                operations: params.messages.at(-1)!.content.includes(target)
                  ? [{ op: 'patch', path, find: target, replace: 'export const ENABLED = true;' }]
                  : [],
              })
            : 'План предложен.';
          emit(text);
          return { text, stop: 'stop' };
        },
      };
      const result = await buildPlan({
        task: `В ${path} включи флаг.`,
        projectDir: root,
        source: { pages: [{ ...page(path), summary: 'Флаги' }], lines: () => [], slice: () => '' },
        inventory: path,
        llm,
        config: {
          ...loadRagConfig({
            contextTokens: 32_768,
            budget: { requestTokens, maxOutputTokens },
          }),
          planChunkChars: 22_000,
          planOverlapLines: 1,
          planMaxFragments,
        },
      });
      for (const call of calls) {
        expect(call.maxTokens).toBeGreaterThanOrEqual(256);
        expect(call.maxTokens).toBeLessThanOrEqual(maxOutputTokens);
        expect(estimateContextMessagesTokens(call.messages)).toBeLessThanOrEqual(
          contextInputTokens(requestTokens, call.maxTokens),
        );
      }
      const fragments = calls
        .map((call) => call.messages.at(-1)!.content)
        .filter((text) => text.includes('ИСХОДНИК (только этот участок)'))
        .map((text) => text.split('```')[1]!);
      return { fragments, result };
    };
    try {
      await mkdir(join(root, 'src'));
      await writeFile(join(root, path), body);
      const small = await run(32_768, 512);
      const large = await run(32_768, 16_384);
      expect(large.fragments.length).toBeGreaterThan(1);
      expect(small.fragments.length).toBeGreaterThan(large.fragments.length);
      expect(Math.max(...small.fragments.map((part) => part.length))).toBeLessThan(
        Math.max(...large.fragments.map((part) => part.length)),
      );
      for (const { fragments, result } of [
        small,
        large,
        await run(8_192, 16_384),
        await run(16_384, 16_384),
      ]) {
        expect(fragments.at(-1)).toContain(target);
        expect(result.truncated).toEqual([]);
        expect(result.instructions.operations).toHaveLength(1);
      }
      const limited = await run(32_768, 512, 2);
      expect(limited.fragments).toHaveLength(2);
      expect(limited.result.truncated).toEqual([path]);
      expect(limited.result.missing.join(' ')).toContain('Показано 2 из');

      // При том же входе средний файл целиком помещается только при большом выходе.
      await writeFile(join(root, path), body.slice(-6_000));
      expect((await run(32_768, 16_384)).fragments).toEqual([]);
      expect((await run(32_768, 512)).fragments.at(-1)).toContain(target);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('делит даже длинную строку без потерь и при лимите отдаёт приоритет найденному узлу', () => {
    const path = 'src/data.ts';
    const longLine = 'x'.repeat(1999) + '🌿' + 'x'.repeat(5999);
    const parts = splitSource(longLine, 2000, 5);
    expect(parts.every((part) => part.text.length <= 2000)).toBe(true);
    expect(parts.map((part) => part.text).join('')).toBe(longLine);
    expect(parts[1]?.text.startsWith('🌿')).toBe(true);
    const tail = '// Важный узел в конце файла';
    const material = renderMaterial(
      {
        pages: [{ ...page(path), raw: longLine + '\n' + tail, nodeEvidence: true }],
        research: {
          fileDescriptions: [],
          findings: [],
          excerpts: [{ path, fromLine: 2, toLine: 2, text: tail }],
        },
        lines: () => [],
        slice: () => '',
      },
      { edit: [path], create: [], read: [], missing: [] },
      3000,
      { ...loadRagConfig({ contextTokens: 32768 }), planChunkChars: 2000, planMaxFragments: 1 },
    );
    expect(material.sent[0]?.content).toBe('partial');
    expect(material.chunked[0]?.fragments.map((f) => f.text)).toEqual([tail]);
    expect(material.missing[0]).toContain('Показано 1 из 6');
  });

  it('разбирает настоящий plan.ts по фрагментам с адресными данными из узлового исследования', async () => {
    const root = fileURLToPath(new URL('../../../..', import.meta.url));
    const path = 'packages/rag/src/planner/plan.ts';
    const contextPath = 'packages/rag/src/planner/select.ts';
    const calls: CompleteParams[] = [];
    const config = loadRagConfig({ contextTokens: 32768, contextCharBudget: 38000 });
    const llm: Llm = {
      async complete(params) {
        calls.push(params);
        return JSON.stringify({ edit: [path], read: [contextPath] });
      },
      async completeFull(params) {
        return { text: await this.complete(params), stop: 'stop' };
      },
      async stream(params, emit) {
        calls.push(params);
        const content = params.messages.at(-1)!.content;
        const anchor = 'const MAX_PARSE_RETRIES = 2;';
        const text = !params.json
          ? 'Отчёт'
          : JSON.stringify({
              summary: 'Пересмотр лимита',
              steps: [{ order: 1, title: 'Изменить лимит', file: path, action: 'Изменить лимит' }],
              operations: content.includes(anchor)
                ? [{ op: 'patch', path, find: anchor, replace: 'const MAX_PARSE_RETRIES = 3;' }]
                : [],
            });
        emit(text);
        return { text, stop: 'stop' };
      },
    };
    const result = await buildPlan({
      task: 'Пересмотри лимит повторов',
      projectDir: root,
      llm,
      config,
      inventory: 'Структура проекта\n'.repeat(5000),
      source: {
        pages: [
          {
            ...page(path),
            nodeEvidence: true,
            text: 'Карточка узла callPlan. Потребитель buildPlan.',
          },
          { ...page(contextPath), nodeEvidence: true, text: 'Карточка узла selectFiles.' },
        ],
        research: {
          fileDescriptions: [],
          findings: [],
          excerpts: [
            { path: contextPath, fromLine: 300, toLine: 301, text: '// SELECT_NODE_NEAR_TAIL' },
          ],
        },
        lines: () => [],
        slice: () => '',
      },
    });
    for (const call of calls) {
      expect(estimateContextMessagesTokens(call.messages)).toBeLessThanOrEqual(
        contextInputTokens(32768, call.maxTokens),
      );
    }
    const sent = calls.map((c) => c.messages.at(-1)!.content);
    expect(sent[0]).toContain('Карточка узла callPlan');
    expect(sent[1]).toContain('Карточка узла selectFiles');
    expect(sent[1]).toContain('// SELECT_NODE_NEAR_TAIL');
    const chunks = sent.filter((t) => t.includes('ИСХОДНИК (только этот участок)'));
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks[0]).toContain('export type PlanBuildResult');
    expect(chunks.at(-1)).toContain('async function repairEmptyPlan');
    expect(chunks.at(-1)).toContain('Уже предложенные операции');
    expect(result.instructions.steps).toHaveLength(1);
    expect(result.instructions.operations).toHaveLength(1);
    expect(result.diffs[0]?.after).toContain('const MAX_PARSE_RETRIES = 3;');
  });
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
