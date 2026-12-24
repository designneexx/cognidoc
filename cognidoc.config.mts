import { defineConfig } from '@cognidoc/config';
import { createLocalLlm } from './integrations/local-llm.ts';

// Единственная точка для обращений core и RAG. Секреты остаются у шлюза.
const model = process.env.COGNIDOC_MODEL?.trim() || 'qwen2-5-coder-32b-instruct-awq';
const contextTokens = 72_000;
const requestTimeoutMs = 180_000;
const llm = createLocalLlm({
  baseURL: process.env.COGNIDOC_GATEWAY_URL?.trim() || 'http://127.0.0.1:3031',
  model,
  timeoutMs: requestTimeoutMs,
  messages: true,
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
    models: { router: model, answer: model, heavy: model },
    contextTokens,
    requestTimeoutMs,
    maxPages: 10,
    maxRounds: 2,
    database: {
      // Строка подключения остаётся в COGNIDOC_DATABASE_URL из .env.
      searchMode: 'lexical',
      galaxyId: 'first-project',
      chunkSize: 512,
      chunkOverlap: 64,
      topK: 24,
      connectionTimeoutMs: 30_000,
      generationTtlMs: 30_000,
    },
  },
});
