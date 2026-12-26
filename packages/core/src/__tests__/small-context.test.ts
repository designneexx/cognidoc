import { contextInputTokens, estimateContextMessagesTokens } from '@cognidoc/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fitAuthorInput } from '../authors/inputBudget';
import { AuthorRole } from '../config';
import type { CompletionRequest, Provider } from '../llm/provider';
import { stubFromShape } from '../system/io/json';
import { analyseSelectedFiles } from '../system/orchestration/selected';
import { fitSourcePieces } from '../system/orchestration/sourceBudget';
import { makeProject } from './fixture';

vi.mock('../system/io/logger', async (original) => ({
  ...(await original<typeof import('../system/io/logger')>()),
  info: vi.fn(),
  itemStarted: vi.fn(),
  itemDone: vi.fn(),
  itemFailed: vi.fn(),
  warn: vi.fn(),
  step: vi.fn(),
  phase: vi.fn(),
  setUnits: vi.fn(),
}));
const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((clean) => clean()));

describe('ядро с окном 32K', () => {
  it('анализирует большой исходник и контекст без переполнения, сохраняет хвост исходника', async () => {
    const source = `import { lib } from './lib';\nexport const entry = '${'абвгдежз'.repeat(9000)}END_OF_ENTRY';`;
    const project = makeProject({
      'entry.ts': source,
      'lib.ts': `export const lib = '${'контекст '.repeat(20000)}';`,
    });
    cleanups.push(project.cleanup);
    const requests: CompletionRequest[] = [];
    const provider: Provider = {
      async complete(request) {
        requests.push(request);
        expect(
          estimateContextMessagesTokens([{ content: request.system }, { content: request.user }]),
        ).toBeLessThanOrEqual(contextInputTokens(32768));
        expect(request.maxTokens).toBe(8192);
        let value = stubFromShape(request.shape, request.role);
        if (request.role === AuthorRole.Engineer)
          value = {
            title: 'Entry',
            purpose: 'Contains an exported value',
            responsibilities: [],
            entities: ['entry'],
            claims: [],
            confidence: 1,
            openQuestions: [],
          };
        if (request.role === AuthorRole.AnatomyRoles) value = {};
        return { text: JSON.stringify(value), model: 'strict-32k', finishReason: 'stop' };
      },
    };
    const result = await analyseSelectedFiles({
      rootDir: project.rootDir,
      paths: ['entry.ts'],
      contextPaths: ['lib.ts'],
      settings: { contextTokens: 32768 },
      provider,
    });
    expect(result.pages['entry.ts']).toBeDefined();
    const sourceRequests = requests.filter(
      (request) => request.role === AuthorRole.Engineer && request.user.includes('КОД:'),
    );
    expect(sourceRequests.length).toBeGreaterThan(1);
    expect(sourceRequests.some((request) => request.user.includes('END_OF_ENTRY'))).toBe(true);
    expect(sourceRequests.some((request) => request.user.includes('import { lib }'))).toBe(true);
    expect(result.complete).toBe(false);
    expect(result.failures.some((failure) => failure.includes('контекст сокращён'))).toBe(true);
    expect(result.failures.some((failure) => failure.includes('не влезает'))).toBe(false);
  }, 30000);

  it('сокращает структурированные данные до сериализации, оставляя JSON корректным', () => {
    const fitted = fitAuthorInput(
      {
        items: Array.from({ length: 100 }, (_, index) => ({
          id: `id-${index}`,
          text: 'пример данных на русском '.repeat(400),
        })),
      },
      JSON.stringify,
      'Return a summary',
      32768,
    );
    expect(fitted.limited).toBe(true);
    const data = JSON.parse(fitted.user.slice(fitted.user.indexOf('{')));
    expect(data.items[0].id).toBe('id-0');
    expect(fitted.user).toContain('МАТЕРИАЛ СОКРАЩЁН');
    expect(
      estimateContextMessagesTokens([{ content: 'Return a summary' }, { content: fitted.user }]),
    ).toBeLessThanOrEqual(contextInputTokens(32768));
  });

  it('разбивает длинную строку без потери текста и с сохранением номера', () => {
    const source = 'абвгд😀'.repeat(9000);
    const pieces = fitSourcePieces([{ label: 'a.ts', text: `   7| ${source}` }], 32768);
    expect(pieces.length).toBeGreaterThan(1);
    expect(pieces.map((piece) => piece.text.slice(6)).join('')).toBe(source);
    expect(pieces.every((piece) => piece.text.startsWith('   7| '))).toBe(true);
  });

  it('не отдаёт всё маленькое окно резерву для диагностики', () => {
    expect(fitAuthorInput('abc', String, 'system', 72_000, [], { requestTokens: 1024 })).toEqual({
      user: 'abc',
      limited: false,
    });
  });

  it('адаптирует фрагменты исходника к общему лимиту запроса', () => {
    const source = 'маркер '.repeat(1_000);
    const pieces = fitSourcePieces([{ label: 'budget.ts', text: `   9| ${source}` }], 32_768, {
      requestTokens: 3_000,
    });

    expect(pieces.length).toBeGreaterThan(1);
    expect(pieces.map((piece) => piece.text.slice(6)).join('')).toBe(source);

    const unadapted = fitSourcePieces([{ label: 'budget.ts', text: `   9| ${source}` }], 32_768, {
      requestTokens: 3_000,
      adaptive: false,
    });
    expect(unadapted).toHaveLength(1);
  });

  it('не сокращает материал по requestTokens при adaptive=false, но сохраняет физическое окно', () => {
    const requestCapOnly = fitAuthorInput(
      'материал '.repeat(2_000),
      (text) => text,
      'Разбери материал',
      32_768,
      [],
      { requestTokens: 3_000, adaptive: false },
    );
    expect(requestCapOnly.limited).toBe(false);

    const physicalWindow = fitAuthorInput(
      'материал '.repeat(20_000),
      (text) => text,
      'Разбери материал',
      3_000,
      [],
      { requestTokens: 1_000, adaptive: false },
    );
    expect(physicalWindow.limited).toBe(true);
  });
});
