import type { CorpusPage, RawPage } from '../corpus/types';
import { truncate } from '../retrieve/budget';
import { lexicalScores } from '../retrieve/lexical';
import { researchPath } from './files';

export type CatalogEntry = { path: string; text: string; page: CorpusPage };

/** Полный адрес отделён от соседнего текста; a.ts не совпадает с a.tsx. */
export function namedPaths(question: string): Set<string> {
  let text = question.replaceAll('\\', '/');
  for (const separator of [
    '\n',
    '\r',
    '\t',
    '`',
    '"',
    "'",
    '(',
    ')',
    '[',
    ']',
    ',',
    ';',
    ':',
    '?',
    '!',
  ])
    text = text.replaceAll(separator, ' ');
  return new Set(
    text
      .split(' ')
      .filter(Boolean)
      .map((word) => (word.endsWith('.') ? word.slice(0, -1) : word)),
  );
}

/** Для fast-снимка имена сущностей полезны даже без авторских описаний. Исходники не читаются. */
export function discoveryCatalog(pages: RawPage[], question: string): CatalogEntry[] {
  const entries = new Map<string, CatalogEntry>();
  for (const page of pages) {
    let path: string;
    try {
      path = researchPath(page.relPath);
    } catch {
      continue;
    }
    const names = (page.nodes ?? []).map((node) =>
      node.owner ? `${node.owner}.${node.name}` : node.name,
    );
    const summary = truncate(
      [page.purpose, ...(page.responsibilities ?? [])].filter(Boolean).join('; '),
      220,
    );
    const symbols = truncate(names.join(', '), 220);
    const text = `${path}\n${summary}\nСущности: ${symbols}`;
    entries.set(path, {
      path,
      text,
      page: {
        path,
        title: page.title ?? page.name ?? path,
        summary,
        text,
        brief: summary,
        nodes: page.nodes ?? [],
        capabilities: page.groups ?? [],
        kind: 'page',
      },
    });
  }
  const ranked = lexicalScores(
    question,
    [...entries.values()].map((entry) => entry.page),
  );
  return [...new Set([...ranked.map((hit) => hit.page.path), ...entries.keys()])].map((path) =>
    entries.get(path)!,
  );
}

/** Порции заканчиваются на границе записи; хвост каталога не теряется в строковом срезе. */
export function catalogBatches(entries: CatalogEntry[], budget: number): CatalogEntry[][] {
  const batches: CatalogEntry[][] = [];
  let current: CatalogEntry[] = [];
  let size = 0;
  for (const entry of entries) {
    const compact = {
      ...entry,
      text: truncate(entry.text, Math.max(entry.path.length, budget - 2)),
    };
    if (current.length && size + compact.text.length + 2 > budget) {
      batches.push(current);
      current = [];
      size = 0;
    }
    current.push(compact);
    size += compact.text.length + 2;
  }
  if (current.length) batches.push(current);
  return batches;
}

/** Объединение списков по позиции: шкалы разных запросов не обязаны совпадать. */
export function fusePaths(lists: string[][], limit = 24): string[] {
  const scores = new Map<string, number>();
  for (const list of lists)
    [...new Set(list)].forEach((path, rank) => {
      scores.set(path, (scores.get(path) ?? 0) + 1 / (60 + rank));
    });
  return [...scores]
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([path]) => path);
}
