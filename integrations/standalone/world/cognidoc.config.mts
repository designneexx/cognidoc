import { defineConfig, createLocalLlm } from 'cognidoc';

function required(name: string) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error('В .env не задано поле ' + name);
  return value;
}

const model = required('COGNIDOC_MODEL');
const contextTokens = Number(
  process.env.RAG_CONTEXT_TOKENS ?? process.env.COGNIDOC_CONTEXT_TOKENS ?? 72_000,
);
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

export default defineConfig({
  world: true,
  universe,
  // Здесь перечисляются API галактик, каждый со своим портом.
  galaxies: [
    { galaxyName: 'tickets', url: 'http://127.0.0.1:5832', tags: ['api', 'билеты'] },
    { galaxyName: 'checkout', url: 'http://127.0.0.1:5833', tags: ['web', 'покупка'] },
  ],
  core: { concurrency: 2 },
  rag: {
    provider: llm.rag,
    budget,
    models: { router: model, answer: model, heavy: model },
    contextTokens,
    requestTimeoutMs,
    database: { url, searchMode: 'lexical' },
  },
});
