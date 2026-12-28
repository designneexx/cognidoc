import { posix } from 'node:path';
import type { CorpusSource, RawDocumentation } from '../corpus/types';
import { exactTermsOf, keysOfText } from '../retrieve/lexical-tokens';
import type { createFileResearch, ResearchFile } from './cache';
import { namedPaths } from './discoveryCatalog';
import { listResearchDirectory, researchPath } from './files';
import { readOne } from './material';
import type { Exploration, ExploreOptions, ExploreRequest } from './types';

const MAX_CANDIDATES = 40;
const MAX_READS = 3;
const MAX_DIRECTORIES = 4;

// Импорт в текущем исходнике полезен также без узлового снимка. Проверяем
// варианты только по известным путям, не открывая ни файлов, ни каталогов.
const relative =
  /\b(?:(?:import|export)\s+(type)\s+[^'";]{1,700}\bfrom|from|import(?:\s*\()?|require\s*\()\s*['"](\.{1,2}\/[^'"\r\n]{1,300})['"]/g;
const extensions = ['.ts', '.tsx', '.js', '.jsx', '.mts', '.cts', '.mjs', '.cjs'];
function imports(file: ResearchFile, known: Set<string>, unresolved: Set<string>) {
  const paths = new Map<string, number>();
  for (const match of file.text.matchAll(relative)) {
    const target = posix.join(posix.dirname(file.path), match[2]!);
    const base = target.replace(/\.[mc]?jsx?$/, '');
    const variants = known.has(target)
      ? [target]
      : extensions
          .flatMap((ext) => [base + ext, base + '/index' + ext])
          .filter((path) => known.has(path));
    if (!variants.length && !base.startsWith('../')) unresolved.add(posix.dirname(target));
    // Типы полезны для проверки контракта, реализация при прочих равных важнее.
    for (const path of variants) paths.set(path, Math.max(paths.get(path) ?? 0, match[1] ? 1 : 4));
  }
  return paths;
}

/** Подсказка по маршруту не подтверждает связь. Источником станет только текст после readOne. */
function candidates(
  state: Exploration,
  question: string,
  published: RawDocumentation | undefined,
  neighbours: Set<string>,
  unresolved: Set<string>,
): Set<string> {
  for (const file of state.files.values()) {
    const page = published?.generation?.nodeGraph ? undefined : published?.pages[file.path];
    for (const source of [file.page, page]) {
      for (const link of source?.dependsOn ?? []) neighbours.add(link.relPath);
      for (const link of source?.usedBy ?? []) neighbours.add(link.relPath);
    }
  }
  const known = new Set([
    ...state.known,
    ...neighbours,
    ...Object.keys(published?.generation?.fileFingerprints ?? {}),
  ]);
  const imported = new Map<string, number>();
  for (const file of state.files.values())
    for (const [path, weight] of imports(file, known, unresolved))
      imported.set(path, (imported.get(path) ?? 0) + weight);

  const named = namedPaths(question);
  // Части пути (src, system и т. п.) сами по себе не являются именами искомых узлов.
  const identifiers = exactTermsOf(
    question
      .split(/\s+/)
      .filter((word) => !/[\\/]/.test(word))
      .join(' '),
  );
  const terms = new Set(keysOfText([question, ...state.queries].join(' ')));
  const context = new Set(
    [...state.files.keys()].flatMap((path) => keysOfText(posix.parse(path).name)),
  );
  const hits = (text: string) => new Set(keysOfText(text).filter((key) => terms.has(key))).size;
  const found = new Set(state.discoveries);
  const scores = new Map<string, number>();
  for (const path of known) {
    if (state.files.has(path) || state.readFailures?.has(path) || state.unavailable?.has(path))
      continue;
    if (path.length > 300 || /\p{Cc}/u.test(path)) continue;
    try {
      if (researchPath(path) !== path) continue;
    } catch {
      continue;
    }
    const name = posix.basename(path);
    const page = published?.pages[path];
    let score = 0;
    if (named.has(path) || named.has(name)) score += 100;
    if (page?.nodes?.some((node) => identifiers.has(node.name.toLowerCase()))) score += 60;
    const references = imported.get(path);
    if (references) {
      score += 20 + Math.min(16, references);
      if (!page) score += 8; // Новый модуль ещё не участвует в обычном поиске по публикации.
      score += 5 * keysOfText(posix.parse(name).name).filter((key) => context.has(key)).length;
    }
    if (neighbours.has(path)) score += 10;
    if (found.has(path)) score += 6;
    score += 12 * Math.min(3, hits(name));
    if (score && page) score += Math.min(6, hits((page.purpose ?? '').slice(0, 300)));
    if (score) scores.set(path, score);
  }
  return new Set(
    [...scores.keys()].sort((a, b) => scores.get(b)! - scores.get(a)!).slice(0, MAX_CANDIDATES),
  );
}

/** Общий предел для всех разделов и повторной подготовки после изменения файлов. */
export function createReviewReader(
  state: Exploration,
  request: ExploreRequest,
  read: ReturnType<typeof createFileResearch>,
  options: ExploreOptions,
  neighbours: (() => Set<string>) | undefined,
  maxFiles: number,
) {
  const attempted = new Set<string>();
  const listed = new Set<string>();
  const limit = Math.min(MAX_READS, maxFiles - state.newFiles);
  return (include: (file: ResearchFile) => void): NonNullable<CorpusSource['review']> => {
    let allowed: Set<string> | undefined;
    const unresolved = new Set<string>();
    const available = () =>
      (allowed ??= candidates(
        state,
        request.guidance?.question(request.question) ?? request.question,
        options.initial,
        neighbours?.() ?? new Set(),
        unresolved,
      ));
    return {
      async discover() {
        if (attempted.size >= limit || listed.size >= MAX_DIRECTORIES) return;
        await request.control.checkpoint();
        available();
        for (const dir of unresolved) {
          if (listed.size >= MAX_DIRECTORIES) break;
          if (state.directories.has(dir) || listed.has(dir)) continue;
          listed.add(dir);
          try {
            const items = await listResearchDirectory(options.rootDir, dir, request.control.signal);
            state.directories.set(dir, items);
            for (const path of items) if (!path.endsWith('/')) state.known.add(path);
            allowed = undefined;
          } catch {
            request.control.signal.throwIfAborted();
          }
          await request.control.checkpoint();
        }
      },
      get candidates() {
        return attempted.size >= limit
          ? []
          : [...available()].filter((path) => !attempted.has(path));
      },
      async read(path) {
        await request.control.checkpoint();
        if (attempted.size >= limit || attempted.has(path) || !available().has(path)) return;
        // Резервируем попытку до await, включая ошибки доступа и параллельные запросы.
        attempted.add(path);
        if (!(await readOne(path, false, read, state, request))) return;
        const file = state.files.get(path)!;
        include(file);
        return file.text.split(/\r?\n/);
      },
    };
  };
}
