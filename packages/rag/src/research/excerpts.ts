import { renderPage } from '../corpus/render';
import { allocateByNeed, truncate } from '../retrieve/budget';
import type { ResearchFile } from './cache';
import type { Edge, Exploration } from './types';

function termsOf(question: string): string[] {
  return [...new Set(question.toLowerCase().match(/[\p{L}\p{N}_./-]{3,}/gu) ?? [])];
}

function relevance(text: string, terms: string[]): number {
  const lower = text.toLowerCase();
  return terms.reduce((score, term) => score + Number(lower.includes(term)), 0);
}

/** Списки сокращаются целыми элементами; последний каталог не исчезает в срезе JSON. */
function fitItems(items: string[], limit: number): string {
  const full = items.join('\n');
  if (full.length <= limit) return full;
  const kept: string[] = [];
  let used = 0;
  const reserve = 80;
  for (const item of items) {
    const size = item.length + Number(kept.length > 0);
    if (used + size + reserve > limit) continue;
    kept.push(item);
    used += size;
  }
  const omitted = `[Не показано элементов: ${items.length - kept.length}; это не полный перечень.]`;
  return omitted.length > limit ? '' : [...kept, omitted].join('\n');
}

function section(title: string, items: string[], limit: number): string {
  if (!items.length) return '';
  const heading = `${title}:\n`;
  const body = fitItems(items, Math.max(0, limit - heading.length));
  return body ? heading + body : '';
}

/** Полные строки с номерами: вопрос и соседние строки имеют приоритет перед префиксом. */
export function renderSourceExcerpt(
  text: string,
  limit: number,
  question: string,
  fromLine = 1,
): string {
  const lines = text.split(/\r?\n/);
  const numbered = lines.map((line, index) => `${fromLine + index}: ${line}`);
  const full = numbered.join('\n');
  if (full.length <= limit) return full;
  const terms = termsOf(question);
  const ranks = lines.map((line, index) => ({
    index,
    score: relevance(line, terms) * 10 + Number(index < 3 || index >= lines.length - 3),
  }));
  for (const item of [...ranks]) {
    if (item.score < 10) continue;
    for (let offset = -2; offset <= 2; offset++) {
      const neighbour = ranks[item.index + offset];
      if (neighbour) neighbour.score += 2;
    }
  }
  ranks.sort((left, right) => right.score - left.score || left.index - right.index);
  const selected = new Set<number>();
  let used = 0;
  const note = `[Показаны отдельные строки из диапазона ${fromLine}–${fromLine + lines.length - 1}; остальные строки не показаны.]`;
  for (const item of ranks) {
    const size = (numbered[item.index]?.length ?? 0) + 4;
    if (used + size + note.length + 1 > limit) continue;
    selected.add(item.index);
    used += size;
  }
  if (note.length > limit) return '';
  const shown: string[] = [];
  let previous = -2;
  for (const index of [...selected].sort((a, b) => a - b)) {
    if (index !== previous + 1) shown.push('…');
    shown.push(numbered[index]!);
    previous = index;
  }
  return [...shown, note].join('\n');
}

/** Существенные сущности не прячутся за длинным вступлением документации. */
function documentation(file: ResearchFile, question: string): string[] {
  const page = file.page;
  const blocks = [
    ...(page.purpose ? [`Назначение: ${truncate(page.purpose, 1500)}`] : []),
    ...(page.nodes ?? []).map((node) => renderPage({ relPath: file.path, nodes: [node] })),
    ...(page.claims ?? []).map((claim) => renderPage({ relPath: file.path, claims: [claim] })),
    ...(page.connections ?? []).map(
      (connection) => `${connection.question} — ${connection.answer}`,
    ),
  ];
  const terms = termsOf(question);
  return blocks
    .map((text, index) => ({ text: truncate(text, 6000), index, score: relevance(text, terms) }))
    .sort((left, right) => right.score - left.score || left.index - right.index)
    .map((item) => item.text);
}

function renderFile(file: ResearchFile, blocks: string[], question: string, limit: number): string {
  const heading = `${file.path} (${file.level}), всего строк: ${file.text.split(/\r?\n/).length}\n`;
  const bodyLimit = Math.max(0, limit - heading.length - 40);
  const docNeed = blocks.join('\n').length;
  const rawNeed = file.text.length + file.text.split(/\r?\n/).length * 8;
  const docShare = file.level === 'analysis' ? 0.65 : 0.1;
  let docLimit = Math.min(docNeed, Math.floor(bodyLimit * docShare));
  const rawLimit = Math.min(rawNeed, bodyLimit - docLimit);
  docLimit += Math.min(Math.max(0, docNeed - docLimit), bodyLimit - docLimit - rawLimit);
  const doc = fitItems(blocks, docLimit);
  const raw = renderSourceExcerpt(file.text, rawLimit, question);
  if (!doc && !raw) return '';
  return [heading, doc ? `ДОКУМЕНТАЦИЯ:\n${doc}` : '', raw ? `ИСХОДНИК:\n${raw}` : '']
    .filter(Boolean)
    .join('\n');
}

/** Резервируем места адресным фрагментам и журналу; остаток делим по реальной потребности. */
export function renderResearchContext(
  state: Exploration,
  hints: string[],
  routeEdges: Edge[],
  question: string,
  limit: number,
): string {
  const files = [...state.files.values()];
  const ledger = files.flatMap((file) => [
    `${file.path} (${file.level}), fingerprint=${file.fingerprint.slice(0, 12)}, описание для графа: ${state.fileDescriptions?.has(file.path) ? 'готово' : 'ещё не сформировано'}`,
    ...(state.nodeAnalyses?.has(file.path) ? [state.nodeAnalyses.get(file.path)!] : []),
    ...(file.limitation ? [file.limitation] : []),
    ...Object.entries(file.dependencies ?? {}).map(
      ([path, hash]) => `Контекст ${file.path}: ${path}#${hash.slice(0, 12)}`,
    ),
  ]);
  const evidence = [...state.analysisEvidence].flatMap(([path, hashes]) =>
    Object.entries(hashes).map(
      ([context, hash]) => `${path} уже учитывал ${context}#${hash.slice(0, 12)}`,
    ),
  );
  const groups: [string, string[]][] = [
    ['ЖУРНАЛ ПРОЧИТАННОГО И АНАЛИЗА', [...ledger, ...evidence]],
    [
      'УЖЕ УСТАНОВЛЕНО (не повторяй findings)',
      state.findings.map(
        (finding) => `${finding.sources.join(', ')}: ${truncate(finding.text, 3000)}`,
      ),
    ],
    ['УЖЕ ВЫПОЛНЕННЫЕ ПОИСКИ (не повторяй)', [...state.queries]],
    [
      'ТЕКУЩИЕ СВЯЗИ ПРОЧИТАННЫХ ФАЙЛОВ',
      state.edges.map((edge) => `${edge.from} → ${edge.to}: ${edge.reason}`),
    ],
    ['НАЙДЕННЫЕ ПУТИ', [...state.discoveries].reverse()],
    ['ИЗВЕСТНЫЕ ПУТИ', [...state.known].reverse()],
    [
      'РАСКРЫТЫЕ КАТАЛОГИ',
      [...state.directories].reverse().flatMap(([path, items]) => [`Каталог ${path}:`, ...items]),
    ],
    [
      'ПОДСКАЗКИ МАРШРУТОВ (не факты)',
      [...hints, ...routeEdges.map((edge) => `${edge.from} → ${edge.to}: ${edge.reason}`)],
    ],
    ['НЕДОСТУПНО', state.errors.slice(-12)],
  ];
  const groupLimits = allocateByNeed(
    groups.map(([title, items]) => title.length + 2 + items.join('\n').length),
    Math.floor(limit * 0.3),
  );
  const parts: string[] = [];
  let left = Math.max(0, limit);
  const append = (text: string): boolean => {
    if (!text || text.length + 2 > left) return false;
    parts.push(text);
    left -= text.length + 2;
    return true;
  };
  groups.forEach(([title, items], index) => append(section(title, items, groupLimits[index] ?? 0)));

  const excerpts = [...state.excerpts.values()].reverse();
  const excerptLimits = allocateByNeed(
    excerpts.map(
      (item) => item.text.length + item.text.split(/\r?\n/).length * 8 + item.path.length + 120,
    ),
    Math.floor(left * 0.5),
  );
  excerpts.forEach((item, index) => {
    const heading = `ВЫБРАННЫЙ ФРАГМЕНТ ${item.path}:${item.fromLine}–${item.toLine}\n`;
    const text = renderSourceExcerpt(
      item.text,
      Math.max(0, (excerptLimits[index] ?? 0) - heading.length),
      question,
      item.fromLine,
    );
    if (text && append(heading + text)) {
      const full = item.text
        .split(/\r?\n/)
        .map((line, index) => `${item.fromLine + index}: ${line}`)
        .join('\n');
      if (text === full) item.fullyShown = true;
    }
  });

  const documents = files.map((file) => documentation(file, question));
  const fileLimits = allocateByNeed(
    files.map(
      (file, index) =>
        documents[index]!.join('\n').length +
        file.text.length +
        file.text.split(/\r?\n/).length * 8 +
        file.path.length +
        160,
    ),
    Math.max(0, left - files.length * 2),
  );
  files.forEach((file, index) =>
    append(renderFile(file, documents[index]!, question, fileLimits[index] ?? 0)),
  );
  return parts.join('\n\n');
}
