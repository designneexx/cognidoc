import { getEncoding } from 'js-tiktoken';
import { describe, expect, it } from 'vitest';
import {
  contextInputTokens,
  contextReserveTokens,
  estimateContextMessagesTokens,
  estimateContextTokens,
  resolveCallBudget,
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

  it('делит общий бюджет запроса на вход, выход и один запас', () => {
    const decision = resolveCallBudget(
      { contextTokens: 72_000, budget: { requestTokens: 64_000 } },
      { model: 'local-model' },
    );

    expect(decision).toEqual({
      windowTokens: 72_000,
      requestTokens: 64_000,
      inputTokens: 41_600,
      maxTokens: 16_000,
      safetyTokens: 6_400,
      adaptive: true,
      feasible: true,
    });
  });

  it('учитывает профиль модели и этап, сохраняя общий потолок', () => {
    const decision = resolveCallBudget(
      {
        contextTokens: 72_000,
        budget: {
          requestTokens: 64_000,
          maxOutputTokens: 16_000,
          models: { 'small-model': { contextTokens: 32_000, requestTokens: 30_000 } },
        },
      },
      { model: 'small-model', maxTokens: 18_000 },
    );

    expect(decision).toMatchObject({
      windowTokens: 32_000,
      requestTokens: 30_000,
      inputTokens: 11_000,
      maxTokens: 16_000,
      safetyTokens: 3_000,
      adaptive: true,
      feasible: true,
    });
  });

  it('не позволяет профилю модели расширить явно заданное общее окно', () => {
    const decision = resolveCallBudget(
      {
        contextTokens: 32_000,
        budget: { models: { 'wide-model': { contextTokens: 128_000 } } },
      },
      { model: 'wide-model' },
    );

    expect(decision.windowTokens).toBe(32_000);
  });

  it('сообщает, когда этапу не хватает минимального корректного выхода', () => {
    const decision = resolveCallBudget(
      { contextTokens: 32_000, budget: { requestTokens: 8_000, maxOutputTokens: 1_000 } },
      { maxTokens: 1_000, minOutputTokens: 1_200 },
    );

    expect(decision.maxTokens).toBe(1_000);
    expect(decision.feasible).toBe(false);
  });

  it('потолок вывода не забирает всё окно, если этап не указал размер ответа', () => {
    const config = { contextTokens: 8_192, budget: { maxOutputTokens: 16_384 } };
    expect(resolveCallBudget(config)).toMatchObject({ maxTokens: 2048, inputTokens: 5324 });
    expect(resolveCallBudget(config, { maxTokens: 4096, inputTokens: 6000 })).toMatchObject({
      maxTokens: 1372,
      inputTokens: 6000,
      safetyTokens: 820,
    });
  });

  it('учитывает место для повторного запроса ровно один раз', () => {
    const config = { contextTokens: 32_000, budget: { requestTokens: 8_000 } };
    const options = { inputReserveTokens: 1024, maxTokens: 1000 };
    expect(resolveCallBudget(config, options).inputTokens).toBe(5176);
    expect(resolveCallBudget(config, { ...options, inputTokens: 5176 }).maxTokens).toBe(1000);
    expect(resolveCallBudget(config, { ...options, inputTokens: 6176 }).feasible).toBe(false);
  });
});
