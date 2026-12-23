import { contextInputTokens, estimateContextMessagesTokens } from '@cognidoc/contracts';
import { describe, expect, it, vi } from 'vitest';
import type { ChatEvent } from '../chat/events';
import { runChat } from '../chat/session';
import { loadRagConfig } from '../config';
import type { CorpusPage } from '../corpus/types';
import type { CompleteParams, Llm } from '../llm';
import { buildCorpusMap } from '../retrieve/map';

describe('answer after adaptive research', () => {
  it('keeps evidence for every requested package when 54 researched files share a 32K window', async () => {
    const packages = [
      'apply',
      'cli',
      'config',
      'contracts',
      'core',
      'doc-mcp-plugin',
      'rag',
      'vscode-apply',
      'web-docs',
    ];
    const pages: CorpusPage[] = packages.flatMap((name) =>
      Array.from({ length: 6 }, (_, index) => {
        const path = `packages/${name}/${index === 0 ? 'package.json' : `src/file${index}.ts`}`;
        const fact = `export const PACKAGE_FACT_${name.replaceAll('-', '_')} = '${name} workflow'; // packages/${name}`;
        return {
          path,
          title: path,
          summary: `Пакет ${name}`,
          brief: `Пакет ${name}`,
          text: 'Исходник прочитан; поведение указано в коде.',
          raw:
            index === 0
              ? JSON.stringify({ name: `@cognidoc/${name}` })
              : index === 1
                ? [
                    '// Начало исходника',
                    '// импорт вспомогательных модулей\n'.repeat(90),
                    fact,
                    '// служебный код\n'.repeat(90),
                  ].join('\n')
                : '// вспомогательная реализация\n'.repeat(60),
          rawState: 'ok',
          nodes: [],
          capabilities: [],
          kind: 'page',
        };
      }),
    );
    const requests: CompleteParams[] = [];
    const llm: Llm = {
      complete: vi.fn(async () =>
        JSON.stringify({ queries: ['пакеты'], expects: 'overview', expectsLong: true }),
      ),
      completeFull: vi.fn(),
      stream: vi.fn(async (request, emit) => {
        requests.push(request);
        emit('Инструкции по пакетам.');
        return { text: 'Инструкции по пакетам.', stop: 'stop' as const };
      }),
    };
    const events: ChatEvent[] = [];
    await runChat({
      question: `Напиши SKILLS для каждого пакета: ${packages.map((name) => `packages/${name}`).join(' ')}`,
      source: {
        pages,
        lines: (path) => pages.find((page) => page.path === path)?.raw?.split('\n') ?? [],
        slice: () => '',
      },
      map: buildCorpusMap(pages),
      llm,
      config: loadRagConfig({
        contextTokens: 32768,
        contextCharBudget: 60000,
        fastContextChars: 28000,
      }),
      mode: 'chat',
      emit: (event) => events.push(event),
      prepared: { paths: pages.map((page) => page.path), calls: 0, chars: 0, rounds: 3 },
    });
    expect(events.filter((event) => event.type === 'error')).toEqual([]);
    expect(requests).toHaveLength(1);
    const request = requests[0]!;
    const material = request.messages.at(-1)!.content;
    for (const name of packages)
      expect(material).toContain(`PACKAGE_FACT_${name.replaceAll('-', '_')}`);
    expect(estimateContextMessagesTokens(request.messages)).toBeLessThanOrEqual(
      contextInputTokens(32768),
    );
    expect(events.at(-1)).toMatchObject({ type: 'done', sources: pages.map((page) => page.path) });
  });

  it('keeps the decisive eleventh file in the answer context and communicates incomplete coverage', async () => {
    const pages: CorpusPage[] = Array.from({ length: 11 }, (_, i) => ({
      path: `p${i}.json`,
      title: `пакет ${i}`,
      summary: `назначение ${i}`,
      text: `метаданные ${i}`,
      brief: `пакет ${i}`,
      raw: i === 10 ? 'DECISIVE_LAST_SOURCE' : `{"name":"p${i}"}`,
      rawState: 'ok',
      nodes: [],
      capabilities: [],
      kind: 'page',
    }));
    const prompts: string[] = [];
    const llm: Llm = {
      complete: vi.fn(async () =>
        JSON.stringify({ queries: ['пакеты'], expects: 'fact', expectsLong: false }),
      ),
      completeFull: vi.fn(),
      stream: vi.fn(async (params: CompleteParams, emit: (text: string) => void) => {
        prompts.push(params.messages.map((message) => message.content).join('\n'));
        emit('Ответ по прочитанным файлам');
        return { text: 'Ответ по прочитанным файлам', stop: 'stop' as const };
      }),
    };
    const events: ChatEvent[] = [];
    await runChat({
      question: 'Что известно о пакетах?',
      source: { pages, lines: () => [], slice: () => '' },
      map: buildCorpusMap(pages),
      llm,
      config: loadRagConfig(),
      mode: 'short',
      emit: (event) => events.push(event),
      prepared: {
        paths: pages.map((page) => page.path),
        calls: 1,
        chars: 100,
        rounds: 1,
        limitation: 'Не проверены внешние вызовы',
      },
    });
    expect(prompts.join('\n')).toContain('DECISIVE_LAST_SOURCE');
    expect(prompts.join('\n')).toContain('Не проверены внешние вызовы');
    expect(events.filter((event) => event.type === 'reading')).toEqual([]);
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'done', sources: pages.map((page) => page.path) }),
    );
  });
});
