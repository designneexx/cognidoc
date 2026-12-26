import { z } from 'zod';

/**
 * Схема того, что проект пишет в `cognidoc.config.*`.
 *
 * Проверяется только то, что можно проверить данными. Провайдеры (`llm`,
 * `provider`, `embedding`) — живые объекты с методами, поэтому у них
 * проверяется форма: наличие нужного метода. Глубже смотреть нечего —
 * реализация чужая, и её ошибки проявятся при первом вызове.
 *
 * Неизвестные ключи отвергаются. Опечатка в `concurrency` иначе молча
 * оставила бы значение по умолчанию, и человек искал бы причину в коде.
 */

const positiveInt = z.number().int().positive();
const nonNegativeInt = z.number().int().nonnegative();
const tokenBudgetSchema = z
  .object({
    requestTokens: positiveInt.optional(),
    maxOutputTokens: positiveInt.optional(),
    safetyMargin: z.number().min(0).max(0.5).optional(),
    adaptive: z.boolean().optional(),
    models: z
      .record(
        z.string().trim().min(1),
        z
          .object({
            contextTokens: positiveInt.optional(),
            requestTokens: positiveInt.optional(),
            maxOutputTokens: positiveInt.optional(),
            safetyMargin: z.number().min(0).max(0.5).optional(),
          })
          .strict(),
      )
      .optional(),
  })
  .strict();

/** Миграция только на входе. Одновременное задание двух имён оставляет
 * лишнее поле, которое отклонит strict(). Ссылки на провайдеры сохраняем. */
function rename(from: string, to: string) {
  return (value: unknown) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
    const data = value as Record<string, unknown>;
    if (data[from] === undefined || data[to] !== undefined) return value;
    const { [from]: field, ...rest } = data;
    return { ...rest, [to]: field };
  };
}
const indexId = rename('galaxyId', 'projectId');
const galaxyName = rename('projectName', 'galaxyName');

function hasMethods(names: string[]): (value: unknown) => boolean {
  return (value: unknown) =>
    typeof value === 'object' &&
    value !== null &&
    names.every((name) => typeof (value as Record<string, unknown>)[name] === 'function');
}

const chatProviderSchema = z.custom<object>(hasMethods(['complete']), {
  message: 'ожидается провайдер с методом complete(request)',
});

const embeddingProviderSchema = z.custom<object>(
  (value: unknown) => {
    if (!hasMethods(['embed'])(value)) return false;

    const candidate = value as { model?: unknown; dimensions?: unknown };

    return typeof candidate.model === 'string' && typeof candidate.dimensions === 'number';
  },
  { message: 'ожидается провайдер с embed(texts), model и dimensions' },
);

const llmProviderSchema = z.custom<object>(hasMethods(['complete']), {
  message: 'ожидается провайдер с методом complete(request)',
});

export const coreSettingsSchema = z
  .object({
    budget: tokenBudgetSchema.optional(),
    nodeGraph: z
      .preprocess(
        (value) => indexId(rename('galaxies', 'projects')(value)),
        z
          .object({
            projectId: z.string().trim().min(1).optional(),
            enabled: z.boolean().optional(),
            documentAll: z.boolean().optional(),
            retainStructure: z.boolean().optional(),
            maxDepth: nonNegativeInt.optional(),
            maxIterations: nonNegativeInt.optional(),
            projects: z
              .array(
                z.preprocess(
                  indexId,
                  z
                    .object({
                      projectId: z.string().trim().min(1),
                      graph: z.string().trim().min(1).optional(),
                      contracts: z.array(z.string().trim().min(1)).optional(),
                    })
                    .strict(),
                ),
              )
              .optional(),
          })
          .strict(),
      )
      .optional(),
    models: z
      .object({ fast: z.string().min(1).optional(), heavy: z.string().min(1).optional() })
      .strict()
      .optional(),
    baseURL: z.string().min(1).optional(),
    llm: llmProviderSchema.optional(),
    customLlm: llmProviderSchema.optional(),
    contextTokens: positiveInt.optional(),
    concurrency: positiveInt.optional(),
    tokenBudget: nonNegativeInt.optional(),
    maxFileChars: positiveInt.optional(),
    chunkChars: positiveInt.optional(),
    hardFileCharLimit: positiveInt.optional(),
    requestTimeoutMs: positiveInt.optional(),
    responseFormat: z.enum(['json', 'xtxt']).optional(),
    maxRetries: positiveInt.optional(),
    useCache: z.boolean().optional(),
  })
  .strict();

export const ragSettingsSchema = z
  .object({
    budget: tokenBudgetSchema.optional(),
    models: z
      .object({
        router: z.string().min(1).optional(),
        answer: z.string().min(1).optional(),
        heavy: z.string().min(1).optional(),
      })
      .strict()
      .optional(),
    baseURL: z.string().min(1).optional(),
    provider: chatProviderSchema.optional(),
    customLlm: llmProviderSchema.optional(),
    embedding: embeddingProviderSchema.optional(),
    database: z
      .preprocess(
        indexId,
        z
          .object({
            searchMode: z.enum(['semantic', 'lexical']).optional(),
            url: z.string().min(1).optional(),
            projectId: z.string().min(1).optional(),
            chunkSize: positiveInt.optional(),
            chunkOverlap: nonNegativeInt.optional(),
            topK: positiveInt.optional(),
            connectionTimeoutMs: positiveInt.optional(),
            generationTtlMs: nonNegativeInt.optional(),
          })
          .strict(),
      )
      .optional(),
    maxPages: positiveInt.optional(),
    contextTokens: positiveInt.optional(),
    contextCharBudget: positiveInt.optional(),
    fastContextChars: positiveInt.optional(),
    maxRounds: positiveInt.optional(),
    requestTimeoutMs: positiveInt.optional(),
  })
  .strict();

const worldName = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(/^[\p{L}\p{N}_-][\p{L}\p{N}_. -]*$/u, 'Ожидается имя без разделителей пути');
const tags = z.array(z.string().trim().min(1).max(64)).max(32);
const memberUrl = z
  .string()
  .trim()
  .transform((value, ctx) => {
    if (/^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?\/?$/iu.test(value)) {
      try {
        const url = new URL(value);
        if (url.port !== '0') return url.origin;
      } catch {
        /* неверный порт */
      }
    }
    ctx.addIssue({
      code: 'custom',
      message: 'Нужен корневой HTTP(S)-адрес localhost, 127.0.0.1 или [::1] без пути и пароля',
    });
    // superRefine сравнивает и отклонённые адреса. Общий z.NEVER дал бы ложный дубль.
    return value;
  });

const settingsSchema = z
  .object({
    world: z.boolean().optional(),
    universe: worldName.optional(),
    galaxyName: worldName.optional(),
    tags: tags.optional(),
    galaxies: z
      .array(
        z.preprocess(
          galaxyName,
          z.object({ galaxyName: worldName, url: memberUrl, tags: tags.optional() }).strict(),
        ),
      )
      .min(1)
      .max(64)
      .optional(),
    projectDir: z.string().min(1).optional(),
    core: coreSettingsSchema.optional(),
    rag: ragSettingsSchema.optional(),
  })
  .strict()
  .superRefine((settings, ctx) => {
    const issue = (path: (string | number)[], message: string) =>
      ctx.addIssue({ code: 'custom', path, message });
    if (settings.world && !settings.universe) issue(['universe'], 'Укажите имя вселенной');
    if (settings.world && !settings.galaxies)
      issue(['galaxies'], 'Перечислите участников вселенной');
    if (!settings.world && settings.galaxies)
      issue(['galaxies'], 'Список участников допустим только при world: true');
    if (!settings.world && settings.universe && !settings.galaxyName)
      issue(['galaxyName'], 'Укажите имя участника');
    const names = new Set<string>();
    const urls = new Set<string>();
    settings.galaxies?.forEach(({ galaxyName, url }, i) => {
      const key = galaxyName.normalize('NFC').toLowerCase();
      if (names.has(key))
        issue(['galaxies', i, 'galaxyName'], 'Повторяется имя галактики ' + galaxyName);
      if (urls.has(url)) issue(['galaxies', i, 'url'], 'Повторяется адрес участника');
      names.add(key);
      urls.add(url);
    });
  });

export const projectSettingsSchema = z.preprocess(
  (value) => galaxyName(rename('members', 'galaxies')(rename('galaxyDir', 'projectDir')(value))),
  settingsSchema,
);
