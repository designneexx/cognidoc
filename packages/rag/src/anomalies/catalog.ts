import type { AtomicNode, NodeGraph } from '@cognidoc/contracts';
import { abortable } from '../chat/control';
import { isTestPath } from '../corpus/load';
import type { DocIndex } from '../index-store';
import { fusePaths } from '../research/discoveryCatalog';
import { researchPath } from '../research/files';
import { exactTermsOf, keysOfText } from '../retrieve/lexical-tokens';

export type GraphSnapshot = {
  graph: NodeGraph;
  hashes: Record<string, string>;
  snapshot: string;
  generation: string;
  generatedAt: string;
};

export type Topic = {
  question: string;
  previous: string;
  paths: string[];
  /** Результаты уже выполненного поиска центра в этом поколении. */
  indexed?: string[];
};
export type CandidateFile = { path: string; nodes: AtomicNode[]; test: boolean };

function overlap(text: string, terms: Set<string>) {
  return new Set(keysOfText(text).filter((word) => terms.has(word))).size;
}

function scoreNode(n: AtomicNode, exact: Set<string>, terms: Set<string>) {
  return (
    (exact.has(n.name.toLowerCase()) ? 50 : 0) +
    overlap(n.name, terms) * 3 +
    (n.role === 'primary' ? 1 : 0) +
    (n.kind === 'файл' ? -2 : 0)
  );
}

/** Из fast-графа берём и объявления, для которых нет отдельных карточек в индексе. */
export function catalogOf(doc: GraphSnapshot) {
  const files = new Map<string, CandidateFile>();
  for (const n of doc.graph.nodes) {
    if (
      n.external ||
      n.projectId !== doc.graph.projectId ||
      !doc.hashes[n.relPath] ||
      n.kind === 'настройка' ||
      n.kind === 'свойство' ||
      n.incomplete ||
      !Number.isSafeInteger(n.fromLine) ||
      n.fromLine < 1 ||
      !Number.isSafeInteger(n.toLine) ||
      n.toLine < n.fromLine
    )
      continue;
    let file = files.get(n.relPath);
    if (!file) {
      try {
        researchPath(n.relPath);
      } catch {
        continue;
      }
      file = { path: n.relPath, nodes: [], test: isTestPath(n.relPath) };
      files.set(n.relPath, file);
    }
    file.nodes.push(n);
  }
  return files;
}

export function rankFiles(files: Map<string, CandidateFile>, text: string) {
  const exact = exactTermsOf(text);
  const terms = new Set(keysOfText(text));
  const named: string[] = [];
  const scored = [...files.values()]
    .map(({ path, nodes, test }) => {
      const direct =
        text.includes(path) ||
        nodes.some(
          (n) => n.name.length >= 5 && exact.has(n.name.toLowerCase()) && /[A-Z_]/.test(n.name),
        );
      if (direct) named.push(path);
      const symbol = nodes.reduce((best, n) => Math.max(best, scoreNode(n, exact, terms)), 0);
      return {
        path,
        score: (direct ? 500 : 0) + overlap(path, terms) * 4 + symbol - (test ? 2 : 0),
      };
    })
    .sort((a, b) => b.score - a.score);
  return { named, ranked: scored.filter((s) => s.score > 1).map((s) => s.path) };
}

export function focusNodes(file: CandidateFile, text: string) {
  const exact = exactTermsOf(text),
    terms = new Set(keysOfText(text));
  const declarations = file.nodes.filter((n) => n.kind !== 'файл');
  const nodes = declarations.length ? declarations : file.nodes;
  return nodes
    .map((n) => ({ n, score: scoreNode(n, exact, terms) }))
    .sort((a, b) => b.score - a.score)
    .map(({ n }) => n);
}

/** Пути из индекса — только подсказки внутри того же поколения и галактики. */
export async function indexedPaths(
  index: Pick<DocIndex, 'searcher' | 'config'>,
  doc: GraphSnapshot,
  query: string,
  signal: AbortSignal,
) {
  if (!index.searcher) return [];
  try {
    signal.throwIfAborted();
    const hits = await abortable(index.searcher.search(query, 14), signal);
    if (hits.generation !== doc.generation) return [];
    const local = (hit: { projectId?: string }) =>
      !hit.projectId || hit.projectId === index.config.projectId;
    return fusePaths([
      hits.fragments.filter(local).map((f) => f.relPath || f.path),
      hits.pages.filter(local).map((f) => f.path),
    ]);
  } catch {
    signal.throwIfAborted();
    return [];
  }
}

/** Дополнение из реальных рёбер. По имени соседей не угадываем. */
export function relatedFiles(graph: NodeGraph, nodes: AtomicNode[]) {
  const ids = new Set(nodes.map((n) => n.id));
  const paths = new Map(
    graph.nodes
      .filter((n) => !n.external && n.projectId === graph.projectId)
      .map((n) => [n.id, n.relPath]),
  );
  const related = new Set<string>();
  for (const test of graph.testLinks ?? []) {
    if (ids.has(test.productionId)) related.add(test.relPath);
  }
  for (const e of graph.explicit) {
    if (e.kind !== 'calls' || !e.to || e.status !== 'resolved') continue;
    const peer = ids.has(e.to) ? e.from : ids.has(e.from) ? e.to : undefined;
    if (peer && paths.has(peer)) related.add(paths.get(peer)!);
  }
  return [...related];
}
