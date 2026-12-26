import { describe, expect, it } from 'vitest';
import { AuthorRole, loadConfig } from '../config';

/**
 * Настройки из конфига проекта в конфигурации прогона.
 *
 * Проверяется порядок источников, а не отдельные поля: ошибка здесь не
 * падает, а молча оставляет значение по умолчанию, и человек ищет причину
 * в коде вместо своего файла.
 *
 * Окружение подменяется через `process.env`, потому что `loadConfig` читает
 * его напрямую — так проверяется настоящий путь, а не копия логики в тесте.
 */

function withEnv<T>(vars: Record<string, string | undefined>, run: () => T): T {
  const saved = new Map<string, string | undefined>();

  for (const [name, value] of Object.entries(vars)) {
    saved.set(name, process.env[name]);
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }

  try {
    return run();
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

const CLEAN = {
  LLM_MODEL_FAST: undefined,
  LLM_MODEL_HEAVY: undefined,
  OPENAI_MODEL: undefined,
  OPEN_AI_BASE_URL: undefined,
  OPENAI_BASE_URL: undefined,
  COGNIDOC_CONCURRENCY: undefined,
  COGNIDOC_TOKEN_BUDGET: undefined,
  COGNIDOC_CONTEXT_TOKENS: undefined,
  COGNIDOC_RESPONSE_FORMAT: undefined,
  COGNIDOC_MAX_RETRIES: undefined,
  COGNIDOC_MAX_TOKENS: undefined,
  COGNIDOC_MAX_OUTPUT_TOKENS: undefined,
};

describe('значения по умолчанию', () => {
  it('без настроек нет транспорта и модели', () => {
    const config = withEnv(CLEAN, () => loadConfig());

    expect(config).not.toHaveProperty('baseURL');
    expect(config).not.toHaveProperty('apiKey');
    expect(config.provider).toBeUndefined();
    expect(config.models).toEqual({ fast: '', heavy: '' });
    expect(config.concurrency).toBe(4);
    expect(config.useCache).toBe(true);
    expect(config.contextTokens).toBe(0);
    expect(config.responseFormat).toBe('json');
    expect(config.maxRetries).toBe(3);
  });
});

describe('настройки из конфига', () => {
  it('задают модели', () => {
    const config = withEnv(CLEAN, () =>
      loadConfig({}, { models: { fast: 'cfg-fast', heavy: 'cfg-heavy' } }),
    );

    expect(config.models).toEqual({ fast: 'cfg-fast', heavy: 'cfg-heavy' });
  });

  it('важнее окружения', () => {
    const config = withEnv(
      { ...CLEAN, LLM_MODEL_FAST: 'env-fast', COGNIDOC_CONCURRENCY: '12' },
      () => loadConfig({}, { models: { fast: 'cfg-fast' }, concurrency: 3 }),
    );

    expect(config.models.fast).toBe('cfg-fast');
    expect(config.concurrency).toBe(3);
  });

  it('флаги командной строки важнее конфига', () => {
    const config = withEnv(CLEAN, () => loadConfig({ concurrency: 9 }, { concurrency: 3 }));

    expect(config.concurrency).toBe(9);
  });

  it('тяжёлая модель наследует быструю, если задана только быстрая', () => {
    const config = withEnv(CLEAN, () => loadConfig({}, { models: { fast: 'only-fast' } }));

    expect(config.models).toEqual({ fast: 'only-fast', heavy: 'only-fast' });
  });

  it('игнорирует ключи, модели и адреса из окружения даже без конфига', () => {
    const env = {
      ...CLEAN,
      LLM_MODEL_FAST: 'env-fast',
      LLM_MODEL_HEAVY: 'env-heavy',
      OPENAI_MODEL: 'env-default',
      OPEN_AI_BASE_URL: 'https://ignored.invalid',
      OPENAI_BASE_URL: 'https://ignored.invalid',
      OPENAI_API_KEY: 'test',
      OPEN_AI_API_KEY: 'test',
    };
    withEnv(env, () => {
      const config = loadConfig();
      expect(config.models).toEqual({ fast: '', heavy: '' });
      expect(config).not.toHaveProperty('apiKey');
      expect(config).not.toHaveProperty('baseURL');
      expect(loadConfig({}, { models: { heavy: 'local' } }).models).toEqual({
        fast: 'local',
        heavy: 'local',
      });
    });
  });

  it('useCache и tokenBudget берутся из конфига', () => {
    const config = withEnv(CLEAN, () => loadConfig({}, { useCache: false, tokenBudget: 500 }));

    expect(config.useCache).toBe(false);
    expect(config.tokenBudget).toBe(500);
  });

  it('окно контекста берётся из конфига и окружения', () => {
    const fromConfig = withEnv(CLEAN, () => loadConfig({}, { contextTokens: 8_192 }));
    expect(fromConfig.contextTokens).toBe(8_192);

    const fromEnv = withEnv({ ...CLEAN, COGNIDOC_CONTEXT_TOKENS: '16000' }, () => loadConfig());
    expect(fromEnv.contextTokens).toBe(16_000);
  });

  it('связывает лимит одного запроса с бюджетом и сохраняет поля явного конфига', () => {
    const fromEnv = withEnv(
      { ...CLEAN, COGNIDOC_MAX_TOKENS: '6000', COGNIDOC_MAX_OUTPUT_TOKENS: '700' },
      () => loadConfig({}, { contextTokens: 32_768 }),
    );
    expect(fromEnv.budget).toEqual({ requestTokens: 6000, maxOutputTokens: 700 });

    const explicit = withEnv(
      { ...CLEAN, COGNIDOC_MAX_TOKENS: '6000', COGNIDOC_MAX_OUTPUT_TOKENS: '700' },
      () => loadConfig({}, { contextTokens: 32_768, budget: { requestTokens: 4096 } }),
    );
    expect(explicit.budget).toEqual({ requestTokens: 4096, maxOutputTokens: 700 });
  });

  it('формат ответа включается явно, а конфиг важнее окружения', () => {
    const fromEnv = withEnv({ ...CLEAN, COGNIDOC_RESPONSE_FORMAT: 'xtxt' }, () => loadConfig());
    expect(fromEnv.responseFormat).toBe('xtxt');
    const fromConfig = withEnv({ ...CLEAN, COGNIDOC_RESPONSE_FORMAT: 'json' }, () =>
      loadConfig({}, { responseFormat: 'xtxt' }),
    );
    expect(fromConfig.responseFormat).toBe('xtxt');
    const explicitJson = withEnv({ ...CLEAN, COGNIDOC_RESPONSE_FORMAT: 'xtxt' }, () =>
      loadConfig({}, { responseFormat: 'json' }),
    );
    expect(explicitJson.responseFormat).toBe('json');
  });

  it('отвергает неизвестный формат из окружения без молчаливого возврата к JSON', () => {
    withEnv({ ...CLEAN, COGNIDOC_RESPONSE_FORMAT: 'markdown' }, () => {
      expect(() => loadConfig()).toThrow('COGNIDOC_RESPONSE_FORMAT');
      expect(loadConfig({}, { responseFormat: 'xtxt' }).responseFormat).toBe('xtxt');
    });
  });
});

describe('пользовательский транспорт', () => {
  it('модель по роли по-прежнему берётся из тира', () => {
    const config = withEnv(CLEAN, () => loadConfig({}, { models: { fast: 'f', heavy: 'h' } }));

    // Анатом работает по файлу — тир «быстрый», Синтетик — «тяжёлый».
    expect(AuthorRole.Anatomist).toBe('anatomist');
    expect(config.models.fast).toBe('f');
    expect(config.models.heavy).toBe('h');
  });
});
