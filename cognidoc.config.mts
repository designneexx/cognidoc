import { defineConfig } from '@cognidoc/config';
import { createLocalLlm } from './integrations/local-llm.ts';

// npm run gateway читает эти же настройки. Адрес API и ключ нужны только серверу.
const model = process.env.COGNIDOC_MODEL?.trim() || 'qwen2-5-coder-32b-instruct-awq';
const contextTokens = Number(process.env.COGNIDOC_CONTEXT_TOKENS ?? 72_000);
const requestTimeoutMs = 180_000;
const requestTokens = Number(process.env.COGNIDOC_MAX_TOKENS ?? 0);
const maxOutputTokens = Number(process.env.COGNIDOC_MAX_OUTPUT_TOKENS ?? 0);
const budget = {
  ...(requestTokens > 0 ? { requestTokens } : {}),
  ...(maxOutputTokens > 0 ? { maxOutputTokens } : {}),
  adaptive: true,
};
const embeddings = process.env.COGNIDOC_EMBEDDINGS?.trim().toLowerCase() ?? 'true';
if (!['true', 'false', '1', '0'].includes(embeddings))
  throw new Error('COGNIDOC_EMBEDDINGS должен быть true или false.');

export const llm = createLocalLlm({
  baseURL: process.env.COGNIDOC_GATEWAY_URL?.trim() || 'http://127.0.0.1:3031',
  model,
  timeoutMs: requestTimeoutMs,
  messages: true,
  maxTokens: maxOutputTokens > 0 ? maxOutputTokens : undefined,
  embeddings:
    embeddings === 'false' || embeddings === '0'
      ? false
      : {
          model: process.env.COGNIDOC_EMBED_MODEL?.trim() ?? 'text-embedding-3-small',
          dimensions: Number(process.env.COGNIDOC_EMBED_DIMENSIONS ?? 1536),
        },
});

export default defineConfig({
  galaxyDir: '.',
  // Для генерации это участник. Конфиг центра находится в integrations/standalone/world.
  world: false,
  universe: process.env.COGNIDOC_UNIVERSE?.trim() || 'Cognidoc',
  galaxyName: process.env.COGNIDOC_GALAXY?.trim() || 'first-project',
  core: {
    llm: llm.core,
    models: { fast: model, heavy: model },
    contextTokens,
    budget,
    requestTimeoutMs,
    concurrency: 2,
    maxFileChars: 12_000,
    chunkChars: 6_000,
    hardFileCharLimit: 400_000,
    responseFormat: 'json',
    maxRetries: 3,
    useCache: true,
    nodeGraph: { enabled: true },
  },
  rag: {
    provider: llm.rag,
    embedding: llm.embedding,
    models: { router: model, answer: model, heavy: model },
    contextTokens: Number(process.env.RAG_CONTEXT_TOKENS ?? contextTokens),
    budget,
    requestTimeoutMs,
    maxPages: 10,
    maxRounds: 2,
    database: {
      // Строка подключения остаётся в COGNIDOC_DATABASE_URL из .env.
      searchMode: llm.embedding ? 'semantic' : 'lexical',
      galaxyId: process.env.COGNIDOC_PROJECT_ID?.trim() || 'first-project',
      chunkSize: 512,
      chunkOverlap: 64,
      topK: 24,
      connectionTimeoutMs: 30_000,
      generationTtlMs: 30_000,
    },
  },
});
