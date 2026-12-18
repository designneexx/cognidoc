import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Command } from 'commander';
import { lexicalScores } from '../packages/rag/src/retrieve/lexical.ts';
import { searchCases } from './fixtures/search-cases.mts';
import { searchCorpus } from './fixtures/search-corpus.mts';

const options = new Command()
  .description(
    'Compare documentation search on fixed Cognidoc questions; no database or embeddings.',
  )
  .option('--live', 'also call the configured chat model (paid calls may apply)')
  .option('--cases <ids>', 'comma-separated case identifiers')
  .option('--output <path>', 'write JSON report to this path')
  .parse()
  .opts<{ live?: boolean; cases?: string; output?: string }>();
const root = resolve(import.meta.dirname, '..');
const { catalog, pages } = await searchCorpus(root);
const selected = options.cases
  ? searchCases.filter((item) => options.cases!.split(',').includes(item.id))
  : searchCases;
if (!selected.length) throw new Error('No matching evaluation cases');
for (const item of selected)
  for (const path of item.relevant)
    if (!catalog.some((page) => page.relPath === path))
      throw new Error(`Missing relevance label: ${path}`);

function metrics(paths: string[], relevant: string[]) {
  const first = paths.findIndex((path) => relevant.includes(path));
  return {
    hitAt5: paths.slice(0, 5).some((path) => relevant.includes(path)) ? 1 : 0,
    recallAt12:
      relevant.filter((path) => paths.slice(0, 12).includes(path)).length / relevant.length,
    reciprocalRank: first < 0 ? 0 : 1 / (first + 1),
  };
}

const rows = selected.map((item) => {
  const started = performance.now();
  const paths = lexicalScores(item.question, pages)
    .slice(0, 12)
    .map(({ page }) => page.path);
  return {
    ...item,
    lexical: { paths, ...metrics(paths, item.relevant), ms: performance.now() - started },
  };
});
const mean = (items: number[]) => items.reduce((sum, value) => sum + value, 0) / items.length;
const report: Record<string, unknown> = {
  corpus: {
    pages: pages.length,
    profile: 'fast-like declarations and manifest metadata; not a generated full-analysis snapshot',
  },
  cases: rows,
  lexical: {
    hitAt5: mean(rows.map((item) => item.lexical.hitAt5)),
    recallAt12: mean(rows.map((item) => item.lexical.recallAt12)),
    mrr: mean(rows.map((item) => item.lexical.reciprocalRank)),
  },
  limitations: [
    'Retrieval only, not final-answer accuracy.',
    'Relevance labels are representative starting files, not an exhaustive set.',
    'This compares no-vector modes; no vector quality comparison is performed.',
  ],
};
if (options.live) {
  const live = await import(pathToFileURL(resolve(root, 'scripts/fixtures/search-live.mts')).href);
  Object.assign(
    report,
    await live.compareAssisted({ root, catalog, pages, cases: selected, metrics }),
  );
}
if (options.output)
  await writeFile(resolve(options.output), `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify(report, null, 2));
