import { describe, expect, it } from 'vitest';
import { contextCharsOf, loadRagConfig, type RagConfig } from '../config';
import { describeFailure, isContextOverflow } from '../llm';
import { fitToBudget } from '../retrieve/budget';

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
  it('по умолчанию общий бюджет не ограничен', () => {
    const loaded = loadRagConfig({});

    /**
     * Ограничение снято сознательно: сильной модели материал нужен целиком,
     * а промах окна лечится явной настройкой. Предел включается только тем,
     * кто его задал — `RAG_CONTEXT_TOKENS`, `RAG_CONTEXT_CHARS` или конфигом.
     */
    expect(loaded.contextTokens).toBe(0);
    expect(Number.isFinite(contextCharsOf(loaded))).toBe(false);
  });

  it('явно заданное окно снова становится пределом', () => {
    const loaded = loadRagConfig({ contextTokens: 32_000 });

    expect(loaded.contextTokens).toBe(32_000);
    expect(contextCharsOf(loaded)).toBe(66_560);
  });

  it('настроенный бюджет урезается до предела окна', () => {
    expect(contextCharsOf(config({ contextCharBudget: 1_000_000 }))).toBe(66_560);
  });

  it('меньший настроенный бюджет остаётся в силе', () => {
    expect(contextCharsOf(config({ contextCharBudget: 20_000 }))).toBe(20_000);
  });

  it('большое окно позволяет больше', () => {
    expect(contextCharsOf(config({ contextTokens: 128_000, contextCharBudget: 1_000_000 }))).toBe(
      266_240,
    );
  });

  it('конфиг без поля окна не превращается в NaN', () => {
    // Тестовые конфиги создаются приведением типа и не знают о новом поле.
    const partial = { contextCharBudget: 30_000 } as unknown as RagConfig;

    expect(contextCharsOf(partial)).toBe(30_000);
  });

  it('не опускается ниже осмысленного минимума', () => {
    // Прежде нижний порог в 4 000 знаков сам превышал маленькое окно.
    // Теперь бюджет сжимается до физического предела.
    expect(contextCharsOf(config({ contextTokens: 100, contextCharBudget: 100 }))).toBe(100);
  });

  it('маленькие окна считаются без превышения', () => {
    // Резерв — не больше половины окна, поэтому входу всегда остаётся место.
    expect(contextCharsOf(config({ contextTokens: 1_000, contextCharBudget: 1_000_000 }))).toBe(
      1_280,
    );
    expect(contextCharsOf(config({ contextTokens: 2_000, contextCharBudget: 1_000_000 }))).toBe(
      2_560,
    );
    expect(contextCharsOf(config({ contextTokens: 4_000, contextCharBudget: 1_000_000 }))).toBe(
      5_120,
    );
  });

  it('окно 8k даёт бюджет меньше 32k', () => {
    // Помимо ответа оставлен запас 820 токенов на отличия токенизатора.
    expect(contextCharsOf(config({ contextTokens: 8_192, contextCharBudget: 1_000_000 }))).toBe(
      17_036,
    );
  });

  it('окно в один токен не превращается в NaN и не обещает места', () => {
    expect(contextCharsOf(config({ contextTokens: 1, contextCharBudget: 1_000_000 }))).toBe(0);
  });

  it('лимит на единицу не обходит общий бюджет', () => {
    const units = [
      { path: 'a', text: 'м'.repeat(10_000) },
      { path: 'b', text: 'м'.repeat(10_000) },
    ];

    const fitted = fitToBudget(units, 1_000, 48_000);
    const total = fitted.reduce((sum, unit) => sum + unit.text.length, 0);

    expect(total).toBeLessThanOrEqual(1_000);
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
