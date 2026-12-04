import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { RagConfig } from '../config';
import type { CorpusPage, CorpusSource } from '../corpus/types';
import type { CompleteParams, CompleteResult, Llm } from '../llm';
import { buildPlan } from '../planner/plan';

/**
 * Материал первого запроса: все цели правки и весь контекст — в одном вызове.
 *
 * Это регресс на прогон, где модель видела только хвост списка чтения и
 * отвечала «исходники целей не показаны». Причина была в бюджете: файлы
 * резались до долей, а повторный отбор заменял материал вместо дополнения.
 * Здесь закреплено, что при неограниченном бюджете каждый файл приходит
 * целиком и с исходником.
 */

function page(path: string): CorpusPage {
  return {
    path,
    title: path,
    summary: 'часть',
    text: 'часть',
    brief: 'часть',
    nodes: [],
    capabilities: [],
    kind: 'page',
  };
}

function sourceOf(pages: CorpusPage[]): CorpusSource {
  return { pages, lines: () => [], slice: () => '' };
}

function config(): RagConfig {
  return {
    routerModel: 'router',
    answerModel: 'answer',
    // Бюджет не ограничен — как по умолчанию после снятия общего лимита.
    contextTokens: 0,
    contextCharBudget: Number.POSITIVE_INFINITY,
    outputCharBudget: 26_000,
    planPages: 12,
    planChunkChars: 22_000,
    planOverlapLines: 10,
    planMaxFragments: 28,
  } as RagConfig;
}

describe('материал первого запроса', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cognidoc-material-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function write(path: string, text: string): void {
    const full = join(dir, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, text, 'utf8');
  }

  it('передаёт исходники всех целей и всего контекста в один вызов', async () => {
    const edit = ['src/edit-a.ts', 'src/edit-b.ts', 'src/edit-c.ts'];
    const read = ['src/read-a.ts', 'src/read-b.ts'];

    for (const [index, path] of [...edit, ...read].entries()) {
      write(path, `export const marker${index} = ${index};\n`);
    }

    const prompts: string[] = [];
    const llm: Llm = {
      async complete(p: CompleteParams): Promise<string> {
        void p;

        return JSON.stringify({ edit, read, create: [], missing: [] });
      },
      async completeFull(p: CompleteParams): Promise<CompleteResult> {
        return { text: await this.complete(p), stop: 'stop' };
      },
      async stream(p: CompleteParams, onDelta: (text: string) => void): Promise<CompleteResult> {
        prompts.push(p.messages.map((message) => message.content).join('\n'));

        const text = JSON.stringify({
          version: 1,
          summary: 'правка',
          steps: [
            {
              order: 1,
              title: 'шаг',
              file: edit[0],
              entity: '',
              place: '',
              action: 'правка',
              code: '',
            },
          ],
          operations: [],
        });
        onDelta(text);

        return { text, stop: 'stop' };
      },
    };

    await buildPlan({
      task: 'правка',
      source: sourceOf([...edit, ...read].map(page)),
      inventory: [...edit, ...read].map((path) => `- ${path}`).join('\n'),
      projectDir: dir,
      llm,
      config: config(),
    });

    const content = prompts[0] ?? '';

    expect(content).toContain('ЦЕЛИ ПРАВКИ');

    for (const [index, path] of [...edit, ...read].entries()) {
      expect(content, path).toContain(`### ${path}`);
      // Исходник целиком, а не заглушка и не обрезанное начало.
      expect(content, path).toContain(`export const marker${index} = ${index};`);
    }

    expect(content).not.toContain('ПОКАЗАНО ЧАСТЬЮ');
    expect(content).not.toContain('Файл крупный');
  });
});
