import { defineConfig, createLocalLlm } from 'cognidoc';

function required(name: string) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error('В .env не задано поле ' + name);
  return value;
}

const model = required('COGNIDOC_MODEL');
const contextTokens = Number(process.env.COGNIDOC_CONTEXT_TOKENS ?? 72_000);
const requestTimeoutMs = 180_000;
const requestTokens = Number(process.env.COGNIDOC_MAX_TOKENS ?? 0);
const maxOutputTokens = Number(process.env.COGNIDOC_MAX_OUTPUT_TOKENS ?? 0);
const budget = {
  ...(requestTokens > 0 ? { requestTokens } : {}),
  ...(maxOutputTokens > 0 ? { maxOutputTokens } : {}),
  adaptive: true,
};
const llm = createLocalLlm({
  baseURL: required('COGNIDOC_GATEWAY_URL'),
  model,
  messages: true,
  timeoutMs: requestTimeoutMs,
});
const universe = required('COGNIDOC_UNIVERSE');
const url = required('COGNIDOC_DATABASE_URL');
const galaxyName = required('COGNIDOC_GALAXY');

export default defineConfig({
  // Участник вселенной. Только центральный RAG запускается с world: true.
  world: false,
  universe,
  galaxyName,
  galaxyDir: '.',
  core: {
    llm: llm.core,
    models: { fast: model, heavy: model },
    contextTokens,
    budget,
    requestTimeoutMs,
    concurrency: 2,
    maxRetries: 3,
    responseFormat: 'json',
    nodeGraph: { enabled: true },
  },
  rag: {
    provider: llm.rag,
    models: { router: model, answer: model, heavy: model },
    contextTokens: Number(process.env.RAG_CONTEXT_TOKENS ?? contextTokens),
    budget,
    requestTimeoutMs,
    database: {
      url,
      searchMode: 'lexical',
      galaxyId: JSON.stringify([universe, galaxyName]),
    },
  },
});
