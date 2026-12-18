import type pg from 'pg';
import { parseDocumentation, toPages } from '../corpus/load';
import type { CorpusPage } from '../corpus/types';
import { lexicalScores } from '../retrieve/lexical';
import type { IndexStoreConfig } from './config';
import { readActiveDocumentation } from './documentation';
import { toIndexedDocuments, type IndexedDocument } from './documents';
import { IndexUnavailableError, pagesOfHits, type PageSearcher } from './retriever';

function storedDocuments(projectId: string, content: string): IndexedDocument[] {
  // Поиск использует опубликованный снимок, не открывает пути из документации.
  const pages = toPages(parseDocumentation(content), '').map((page) => {
    const { path, title, summary, text, brief, nodes, capabilities, kind } = page;
    return { path, title, summary, text, brief, nodes, capabilities, kind };
  });
  return toIndexedDocuments(projectId, pages);
}

function searchable(document: IndexedDocument): CorpusPage {
  return {
    path: document.metadata.path,
    title: document.metadata.name ?? document.metadata.title,
    // Документ уже содержит описание: повтор в summary давал ему двойной вес.
    summary: '',
    text: document.text,
    brief: '',
    nodes: [],
    capabilities: document.metadata.capabilities,
    kind: document.metadata.kind,
  };
}

/** Поиск по словам, именам сущностей и путям без вычисления фиктивных векторов. */
export function createLexicalSearcher(pool: pg.Pool, config: IndexStoreConfig): PageSearcher {
  let cached:
    | {
        generation: string;
        content: string;
        documents: Map<CorpusPage, IndexedDocument>;
        checked: number;
      }
    | undefined;
  async function current() {
    if (cached && Date.now() - cached.checked < config.generationTtlMs) return cached;
    const stored = await readActiveDocumentation(pool, config.projectId);
    if (!stored) throw new IndexUnavailableError('Документация ещё не опубликована для поиска.');
    const documents =
      cached?.generation === stored.generation && cached.content === stored.content
        ? cached.documents
        : new Map(
            storedDocuments(config.projectId, stored.content).map((document) => [
              searchable(document),
              document,
            ]),
          );
    cached = {
      generation: stored.generation,
      content: stored.content,
      documents,
      checked: Date.now(),
    };
    return cached;
  }
  return {
    async search(query, limit) {
      const snapshot = await current();
      const found = lexicalScores(query, [...snapshot.documents.keys()]);
      // Несколько совпавших сущностей одной страницы не вытесняют остальные страницы.
      const all = found.map(({ page, score }) => {
        const document = snapshot.documents.get(page)!;
        return { ...document.metadata, text: document.text, score };
      });
      const pages = pagesOfHits(all, limit);
      const best = pages.map((page) => all.find((item) => item.path === page.path)!);
      const wanted = new Set(pages.map((page) => page.path));
      const extras = all.filter((item) => wanted.has(item.path) && !best.includes(item));
      const fragments = [...best, ...extras].slice(0, Math.max(limit * 4, config.topK));
      return { pages, fragments, generation: snapshot.generation };
    },
    invalidate() {
      cached = undefined;
    },
  };
}
