import { loadProjectConfig } from '@cognidoc/config';
import { estimateContextMessagesTokens } from '@cognidoc/contracts';
import { createResearchControl } from '../../packages/rag/src/chat/control.ts';
import { loadRagConfig } from '../../packages/rag/src/config.ts';
import type { CorpusPage, RawPage } from '../../packages/rag/src/corpus/types.ts';
import { createLlm, type CompleteParams, type Llm } from '../../packages/rag/src/llm.ts';
import { discoverResearch } from '../../packages/rag/src/research/discovery.ts';
import { lexicalScores } from '../../packages/rag/src/retrieve/lexical.ts';
import type { searchCases } from './search-cases.mts';

type Metrics = { hitAt5: number; recallAt12: number; reciprocalRank: number };
type Params = {
  root: string;
  catalog: RawPage[];
  pages: CorpusPage[];
  cases: typeof searchCases;
  metrics(paths: string[], relevant: string[]): Metrics;
};

/** Calls only the configured chat provider; credentials are never added to the report. */
export async function compareAssisted(params: Params) {
  const { settings } = await loadProjectConfig({ start: params.root });
  const config = loadRagConfig(settings.rag ?? {});
  const llm = createLlm(config, settings.rag?.provider, settings.rag?.customLlm);
  const originalFetch = globalThis.fetch;
  const gateway = process.env.COGNIDOC_GATEWAY_URL?.trim();
  if (!gateway) throw new Error('Для --live укажите COGNIDOC_GATEWAY_URL локального шлюза');
  const allowedOrigin = new URL(gateway);
  if (
    allowedOrigin.protocol !== 'http:' ||
    !['127.0.0.1', 'localhost'].includes(allowedOrigin.hostname)
  )
    throw new Error('Для --live нужен локальный шлюз Cognidoc');
  allowedOrigin.hostname = '127.0.0.1';
  const network = { requests: 0, embeddings: 0, rejected: 0 };
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname.toLowerCase().includes('embedding')) {
      network.embeddings++;
      throw new Error('Embedding request is forbidden in this evaluation');
    }
    if (url.origin !== allowedOrigin.origin || !['/complete', '/stream'].includes(url.pathname)) {
      network.rejected++;
      throw new Error('Request outside the configured provider is forbidden');
    }
    network.requests++;
    return originalFetch(input, { ...init, redirect: 'error' });
  };
  const started = performance.now();
  const rows: Array<{
    id: string;
    paths: string[];
    queries: string[];
    limited: boolean;
    metrics: Metrics;
    ms: number;
    calls: number;
    inputTokensEstimate: number;
    maxInputTokensEstimate: number;
    failures: number;
  }> = [];
  try {
    // Two questions in parallel; each helper keeps its own bounded sequence of batches.
    for (let offset = 0; offset < params.cases.length; offset += 2) {
      const pair = await Promise.all(
        params.cases.slice(offset, offset + 2).map(async (item) => {
          const control = createResearchControl();
          const timeout = setTimeout(() => control.stop(), 300_000);
          const usage = {
            calls: 0,
            inputTokensEstimate: 0,
            maxInputTokensEstimate: 0,
            failures: 0,
          };
          const begin = performance.now();
          const count = (request: CompleteParams) => {
            usage.calls++;
            const tokens = estimateContextMessagesTokens(request.messages);
            usage.inputTokensEstimate += tokens;
            usage.maxInputTokensEstimate = Math.max(usage.maxInputTokensEstimate, tokens);
          };
          const measured: Llm = {
            async complete(request) {
              count(request);
              try {
                return await llm.complete(request);
              } catch (error) {
                usage.failures++;
                const status = (error as { status?: number }).status;
                if (status === 401 || status === 403) control.stop();
                throw error;
              }
            },
            async completeFull(request) {
              count(request);
              return llm.completeFull(request);
            },
            async stream(request, emit) {
              count(request);
              return llm.stream(request, emit);
            },
          };
          try {
            const result = await discoverResearch({
              question: item.question,
              catalog: params.catalog,
              llm: measured,
              config,
              control,
              emit: () => {},
              onUsage: () => {},
              search: async (query) =>
                lexicalScores(query, params.pages)
                  .slice(0, 12)
                  .map(({ page }) => page.path),
            });
            const paths = result.paths.slice(0, 12);
            const row = {
              id: item.id,
              paths,
              queries: result.queries,
              limited: result.limited,
              metrics: params.metrics(paths, item.relevant),
              ms: performance.now() - begin,
              ...usage,
            };
            process.stderr.write(
              `${item.id}: hit@5=${row.metrics.hitAt5}, calls=${usage.calls}, limited=${result.limited}\n`,
            );
            return row;
          } finally {
            clearTimeout(timeout);
          }
        }),
      );
      rows.push(...pair);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
  const mean = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;
  return {
    assistedCases: rows,
    assisted: {
      model: config.routerModel,
      hitAt5: mean(rows.map((row) => row.metrics.hitAt5)),
      recallAt12: mean(rows.map((row) => row.metrics.recallAt12)),
      mrr: mean(rows.map((row) => row.metrics.reciprocalRank)),
      elapsedMs: performance.now() - started,
      calls: rows.reduce((sum, row) => sum + row.calls, 0),
      inputTokensEstimate: rows.reduce((sum, row) => sum + row.inputTokensEstimate, 0),
      maxInputTokensEstimate: Math.max(...rows.map((row) => row.maxInputTokensEstimate)),
      failures: rows.reduce((sum, row) => sum + row.failures, 0),
      network,
    },
  };
}
