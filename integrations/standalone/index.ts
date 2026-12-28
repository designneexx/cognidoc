import { defineConfig } from '@cognidoc/config';
import { createLocalLlm } from '../local-llm.ts';

export { createLocalLlm, defineConfig };
export type FileSettings = Parameters<typeof defineConfig>[0];

function required(name: string) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error('В .env.cognidoc или .env не задано поле ' + name);
  return value;
}

function positive(name: string, fallback?: number) {
  const raw = process.env[name]?.trim();
  if (!raw && fallback !== undefined) return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0 || value > 2_147_483_647)
    throw new Error('Укажите положительное целое число в ' + name);
  return value;
}

function embeddings() {
  const enabled = process.env.COGNIDOC_EMBEDDINGS?.trim().toLowerCase();
  if (!enabled || enabled === 'false' || enabled === '0') return false;
  if (enabled !== 'true' && enabled !== '1')
    throw new Error('COGNIDOC_EMBEDDINGS должен быть true или false.');
  return {
    model: required('COGNIDOC_EMBED_MODEL'),
    dimensions: positive('COGNIDOC_EMBED_DIMENSIONS'),
  };
}

/** Собирается только при вызове из конфига уже выбранного корня.
 * Файл окружения и список других репозиториев здесь не ищутся. */
export function createLocalConfig(options: FileSettings = {}): FileSettings {
  const { core, rag, world = false } = options;
  const universe = options.universe?.trim() || process.env.COGNIDOC_UNIVERSE?.trim();
  if (world && !universe) throw new Error('Для центра задайте COGNIDOC_UNIVERSE.');
  const galaxyName =
    universe && !world ? options.galaxyName?.trim() || required('COGNIDOC_GALAXY') : undefined;
  const model = required('COGNIDOC_MODEL');
  const contextTokens = positive('COGNIDOC_CONTEXT_TOKENS', 72_000);
  const requestTokens = positive('COGNIDOC_MAX_TOKENS', Math.min(64_000, contextTokens));
  const maxOutputTokens = positive(
    'COGNIDOC_MAX_OUTPUT_TOKENS',
    Math.min(16_000, Math.max(1, Math.floor(requestTokens / 4))),
  );
  if (requestTokens > contextTokens)
    throw new Error('COGNIDOC_MAX_TOKENS превышает COGNIDOC_CONTEXT_TOKENS.');
  if (maxOutputTokens >= requestTokens)
    throw new Error('COGNIDOC_MAX_OUTPUT_TOKENS должен быть меньше COGNIDOC_MAX_TOKENS.');
  const budget = { requestTokens, maxOutputTokens, adaptive: true };
  const concurrency = core?.concurrency ?? positive('COGNIDOC_CONCURRENCY', 2);
  const requestTimeoutMs = 180_000;
  const llm = createLocalLlm({
    baseURL: required('COGNIDOC_GATEWAY_URL'),
    model,
    maxTokens: maxOutputTokens,
    messages: true,
    timeoutMs: requestTimeoutMs,
    embeddings: embeddings(),
  });
  const database = rag?.database;
  const embedding = rag?.embedding ?? llm.embedding;
  return {
    world,
    ...options,
    ...(universe && { universe }),
    ...(galaxyName && { galaxyName }),
    core: world
      ? { concurrency, ...core }
      : {
          ...(!core?.customLlm && { llm: llm.core }),
          contextTokens,
          requestTimeoutMs,
          concurrency,
          maxRetries: 3,
          responseFormat: 'json',
          ...core,
          models: { fast: model, heavy: model, ...core?.models },
          budget: { ...budget, ...core?.budget },
          nodeGraph: { enabled: true, ...core?.nodeGraph },
        },
    rag: {
      ...(!rag?.customLlm && { provider: llm.rag }),
      ...(embedding && { embedding }),
      contextTokens: rag?.contextTokens ?? positive('RAG_CONTEXT_TOKENS', contextTokens),
      requestTimeoutMs,
      ...rag,
      models: { router: model, answer: model, heavy: model, ...rag?.models },
      budget: { ...budget, ...rag?.budget },
      database: {
        url: database?.url ?? required('COGNIDOC_DATABASE_URL'),
        searchMode: embedding ? 'semantic' : 'lexical',
        ...(galaxyName &&
          !database?.projectId && {
            galaxyId: JSON.stringify([universe, galaxyName]),
          }),
        ...database,
      },
    },
  };
}
