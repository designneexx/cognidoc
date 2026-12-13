import { getEncoding } from 'js-tiktoken';
import { describe, expect, it } from 'vitest';
import {
  contextInputTokens,
  contextReserveTokens,
  estimateContextMessagesTokens,
  estimateContextTokens,
} from '../context-window';

describe('общий бюджет окна модели', () => {
  it('не занижает русскую документацию по старому коэффициенту символов', () => {
    const text =
      'Исследование конфигурации генератора документации и ограничения контекстного окна модели. '.repeat(
        800,
      );
    expect(estimateContextTokens(text)).toBeGreaterThanOrEqual(28_801);
    expect(estimateContextTokens(text)).toBeGreaterThan(Math.ceil(text.length / 3.2));
    expect(estimateContextTokens(text)).toBeGreaterThan(contextInputTokens(32_768));
  });

  it('считает обе кодировки для JSON и специальные последовательности как данные', () => {
    const text = JSON.stringify({
      source: 'const token = "<|endoftext|>"; // проверка источника',
      paths: ['packages/core/src/system/orchestration/run/context.ts'],
      note: 'Не обрезать условия и ограничения: 😀',
    });
    const expected = Math.max(
      ...(['cl100k_base', 'o200k_base'] as const).map(
        (name) => getEncoding(name).encode(text, [], []).length,
      ),
    );
    expect(estimateContextTokens(text)).toBe(expected);
    expect(estimateContextMessagesTokens([{ content: text }, { content: 'Вопрос' }])).toBe(
      expected + estimateContextTokens('Вопрос') + 19,
    );
  });

  it('оставляет место ответу и запас для окна 32K', () => {
    expect(contextReserveTokens(32_768)).toBe(8192);
    expect(contextInputTokens(32_768)).toBe(21_299);
    expect(contextInputTokens(32_768, 4096)).toBe(25_395);
    expect(contextInputTokens(32_768, 40_000)).toBe(0);
    expect(contextReserveTokens(1000)).toBe(500);
    expect(contextInputTokens(1000)).toBe(400);
  });

  it('не вводит ограничение при незаданном окне', () => {
    for (const window of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(contextInputTokens(window)).toBe(Number.POSITIVE_INFINITY);
      expect(contextReserveTokens(window)).toBe(0);
    }
    expect(estimateContextTokens('')).toBe(0);
    expect(contextInputTokens(32_768, 0)).toBe(contextInputTokens(32_768));
  });
});
