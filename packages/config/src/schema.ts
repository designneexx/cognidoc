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
    nodeGraph: z
      .object({
        projectId: z.string().trim().min(1).optional(),
        documentAll: z.boolean().optional(),
        retainStructure: z.boolean().optional(),
        maxDepth: nonNegativeInt.optional(),
        maxIterations: nonNegativeInt.optional(),
        projects: z
          .array(
            z
              .object({
                projectId: z.string().trim().min(1),
                graph: z.string().trim().min(1).optional(),
                contracts: z.array(z.string().trim().min(1)).optional(),
              })
              .strict(),
          )
          .optional(),
      })
      .strict()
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
      .strict()
      .optional(),
    maxPages: positiveInt.optional(),
    contextTokens: positiveInt.optional(),
    contextCharBudget: positiveInt.optional(),
    fastContextChars: positiveInt.optional(),
    maxRounds: positiveInt.optional(),
    requestTimeoutMs: positiveInt.optional(),
  })
  .strict();

export const projectSettingsSchema = z
  .object({
    projectDir: z.string().min(1).optional(),
    core: coreSettingsSchema.optional(),
    rag: ragSettingsSchema.optional(),
  })
  .strict();
