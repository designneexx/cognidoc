import { estimateContextMessagesTokens, resolveCallBudget } from '@cognidoc/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { contextMessages } from '../chat/stages/budget';
import { contextCharsOf, loadRagConfig, resolveContextBudget, type RagConfig } from '../config';
import { describeFailure, isContextOverflow } from '../llm';

afterEach(() => vi.unstubAllEnvs());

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

  it('адаптивный общий потолок пересчитывается для модели и лимита ответа этапа', () => {
    const loaded = loadRagConfig({
      contextTokens: 72_000,
      models: { router: 'router', answer: 'small', heavy: 'heavy' },
      budget: {
        requestTokens: 64_000,
        maxOutputTokens: 16_000,
        models: { small: { contextTokens: 32_000, requestTokens: 30_000 } },
      },
    });

    expect(contextCharsOf(loaded, 'small', 4_000)).toBe(73_600);
    expect(contextCharsOf(loaded, 'heavy', 4_000)).toBe(171_520);
  });

  it('фиксированный бюджет всё равно учитывает окно модели и потолок этапа', () => {
    const loaded = loadRagConfig({
      contextTokens: 72_000,
      models: { router: 'router', answer: 'small', heavy: 'heavy' },
      budget: {
        adaptive: false,
        requestTokens: 64_000,
        maxOutputTokens: 16_000,
        models: { small: { contextTokens: 32_000, requestTokens: 30_000 } },
      },
    });

    expect(contextCharsOf(loaded, 'small', 4_000)).toBe(79_360);
    expect(contextCharsOf(loaded, 'heavy', 4_000)).toBe(194_560);

    const messages = contextMessages({
      system: 'Системные инструкции.',
      question: 'Найди важные детали.',
      blocks: [{ heading: 'Материал:', text: 'пример '.repeat(30_000) }],
      config: loaded,
      model: 'small',
      maxTokens: 4_000,
    });
    const physicalBudget = resolveContextBudget(loaded, { model: 'small', maxTokens: 4_000 });
    expect(estimateContextMessagesTokens(messages)).toBeLessThanOrEqual(physicalBudget.inputTokens);
  });

  it('env-only output cap does not leave the static window budget stale', () => {
    vi.stubEnv('RAG_CONTEXT_TOKENS', '32000');
    vi.stubEnv('COGNIDOC_MAX_OUTPUT_TOKENS', '4000');
    const loaded = loadRagConfig({});

    expect(contextCharsOf(loaded, undefined, 4000)).toBe(79_360);
  });

  it('сжимает сообщения по фактическому адаптивному бюджету, а не только проверяет итог', () => {
    const loaded = loadRagConfig({
      contextTokens: 32_000,
      models: { router: 'router', answer: 'small', heavy: 'heavy' },
      budget: { requestTokens: 10_000, maxOutputTokens: 2_000 },
    });
    const messages = contextMessages({
      system: 'Ты отвечаешь по исходникам.',
      question: 'Найди важные детали.',
      blocks: [{ heading: 'Материал:', text: 'пример '.repeat(30_000) }],
      config: loaded,
      model: 'small',
      maxTokens: 1_000,
    });
    const decision = resolveCallBudget(
      { contextTokens: loaded.contextTokens, budget: loaded.budget },
      { model: 'small', maxTokens: 1_000 },
    );

    expect(decision).toMatchObject({ requestTokens: 10_000, maxTokens: 1_000, inputTokens: 8_000 });
    expect(estimateContextMessagesTokens(messages)).toBeLessThanOrEqual(decision.inputTokens);
    expect(messages[1]?.content.length).toBeLessThan(30_000);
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
