import { describe, expect, it } from 'vitest';
import { assertFitsWindow, ContextWindowExceededError, reserveFor } from '../llm/contextWindow';

/**
 * Окно контекста — физический предел, а не пожелание.
 *
 * Проверяется арифметика резерва и отказ до отправки. Последнее важнее:
 * запрос сверх окна провайдер отвергает целиком, и причина приходит сырым
 * текстом, по которому не видно, какой параметр менять.
 */

describe('резерв под ответ', () => {
  it('без окна резерва нет', () => {
    expect(reserveFor(0)).toBe(0);
    expect(reserveFor(Number.POSITIVE_INFINITY)).toBe(0);
  });

  it('на обычном окне — четверть, но не меньше двух тысяч', () => {
    expect(reserveFor(32_000)).toBe(8_000);
    expect(reserveFor(128_000)).toBe(32_000);
    expect(reserveFor(4_000)).toBe(2_000);
  });

  it('на маленьком окне не превышает половину', () => {
    expect(reserveFor(1_000)).toBe(500);
    expect(reserveFor(2_000)).toBe(1_000);
    expect(reserveFor(100)).toBe(50);
  });
});

describe('проверка запроса', () => {
  it('без окна ничего не ограничивает', () => {
    expect(() =>
      assertFitsWindow({ contextTokens: 0, system: 'с', user: 'м'.repeat(100_000) }),
    ).not.toThrow();
  });

  it('пропускает запрос ровно по границе', () => {
    // Окно 3 000, резерв 1 500, входу остаётся 1 500 токенов = 4 500 знаков.
    expect(() =>
      assertFitsWindow({ contextTokens: 3_000, system: '', user: 'м'.repeat(4_500) }),
    ).not.toThrow();
  });

  it('отклоняет запрос на знак больше границы', () => {
    expect(() =>
      assertFitsWindow({ contextTokens: 3_000, system: '', user: 'м'.repeat(4_501) }),
    ).toThrow(ContextWindowExceededError);
  });

  it('крошечное окно не даёт резерву съесть весь вход', () => {
    // Окно 100, резерв 50, входу 50 токенов = 150 знаков.
    expect(() =>
      assertFitsWindow({ contextTokens: 100, system: '', user: 'м'.repeat(150) }),
    ).not.toThrow();
    expect(() =>
      assertFitsWindow({ contextTokens: 100, system: '', user: 'м'.repeat(151) }),
    ).toThrow(ContextWindowExceededError);
  });

  it('объясняет, какой параметр менять', () => {
    expect(() =>
      assertFitsWindow({
        contextTokens: 1_000,
        system: '',
        user: 'м'.repeat(10_000),
        label: 'engineer · src/a.ts',
        model: 'small',
      }),
    ).toThrow('COGNIDOC_CONTEXT_TOKENS');
  });
});
