import { describe, expect, it } from 'vitest';
import { contextCharsOf, loadRagConfig, type RagConfig } from '../config';
import { describeFailure, isContextOverflow } from '../llm';

/**
 * Переполнение окна контекста проверяется по причине, а не по симптому.
 *
 * Причина была арифметической: бюджет по умолчанию — миллион символов, то есть
 * около трёхсот тысяч токенов, больше любого окна. Каждый запрос отвергался
 * целиком, и на слабой модели разговор не начинался вовсе. Здесь закреплено,
 * что бюджет выводится из окна модели и что превысить его нельзя.
 */

function config(overrides: Partial<RagConfig>): RagConfig {
  return {
    contextTokens: 32_000,
    contextCharBudget: 1_000_000,
    ...overrides,
  } as RagConfig;
}

describe('бюджет контекста', () => {
  it('по умолчанию не превышает скромное окно модели', () => {
    const loaded = loadRagConfig({});

    // Окно 32 000 токенов минус четверть на ответ — заметно меньше миллиона,
    // и именно это значение уходило в запрос раньше.
    expect(loaded.contextCharBudget).toBeLessThan(100_000);
    expect(loaded.contextCharBudget).toBeGreaterThan(20_000);
    expect(loaded.contextTokens).toBe(32_000);
  });

  it('настроенный бюджет урезается до предела окна', () => {
    expect(contextCharsOf(config({ contextCharBudget: 1_000_000 }))).toBe(76_800);
  });

  it('меньший настроенный бюджет остаётся в силе', () => {
    expect(contextCharsOf(config({ contextCharBudget: 20_000 }))).toBe(20_000);
  });

  it('большое окно позволяет больше', () => {
    expect(contextCharsOf(config({ contextTokens: 128_000, contextCharBudget: 1_000_000 }))).toBe(
      307_200,
    );
  });

  it('конфиг без поля окна не превращается в NaN', () => {
    // Тестовые конфиги создаются приведением типа и не знают о новом поле.
    const partial = { contextCharBudget: 30_000 } as unknown as RagConfig;

    expect(contextCharsOf(partial)).toBe(30_000);
  });

  it('не опускается ниже осмысленного минимума', () => {
    expect(contextCharsOf(config({ contextTokens: 100, contextCharBudget: 100 }))).toBe(4_000);
  });
});

describe('сообщение о переполнении', () => {
  it('узнаёт отказ провайдера по разным формулировкам', () => {
    for (const message of [
      "This model's maximum context length is 8192 tokens",
      '{"error":{"code":"context_length_exceeded"}}',
      'prompt is too long: 200000 tokens',
    ]) {
      expect(isContextOverflow(new Error(message))).toBe(true);
    }
  });

  it('объясняет, какой параметр менять, вместо сырого текста', () => {
    const text = describeFailure(new Error('maximum context length is 8192 tokens'));

    expect(text).toContain('RAG_CONTEXT_TOKENS');
    expect(text).toContain('RAG_CONTEXT_CHARS');
    expect(text).not.toBe('maximum context length is 8192 tokens');
  });

  it('не подменяет постороннюю ошибку', () => {
    expect(describeFailure(new Error('нет ключа API'))).toBe('нет ключа API');
  });

  it('понимает не-Error значения', () => {
    expect(isContextOverflow('context window exceeded')).toBe(true);
    expect(describeFailure('что-то пошло не так')).toBe('Неизвестная ошибка');
  });
});
