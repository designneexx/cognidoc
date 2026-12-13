import type { ResearchDecision } from '../schemas/research';
import { researchPath } from './files';
import type { Exploration, ExploreRequest } from './types';

/** Показывает выбранные строки уже прочитанного снимка, не вызывая авторов повторно. */
export function inspectLines(
  range: ResearchDecision['inspect'][number],
  state: Exploration,
  request: ExploreRequest,
): boolean {
  let path: string;
  try {
    path = researchPath(range.path);
  } catch {
    return false;
  }
  const file = state.files.get(path);
  if (!file) return false;
  const key = JSON.stringify([path, file.fingerprint, range.fromLine, range.toLine]);
  if (state.excerpts.has(key)) return false;
  const lines = file.text.split(/\r?\n/);
  if (range.fromLine > lines.length) {
    state.errors.push(
      `${path}: строка ${range.fromLine} за пределами файла (${lines.length} строк)`,
    );
    return false;
  }
  const toLine = Math.min(range.toLine, lines.length);
  const earlier = [...state.excerpts.values()].filter(
    (item) => item.path === path && item.fullyShown,
  );
  const covered = Array.from(
    { length: toLine - range.fromLine + 1 },
    (_, index) => range.fromLine + index,
  ).every((line) => earlier.some((item) => item.fromLine <= line && item.toLine >= line));
  if (covered) return false;
  const text = lines.slice(range.fromLine - 1, toLine).join('\n');
  state.excerpts.set(key, { path, fromLine: range.fromLine, toLine, text });
  request.emit({
    type: 'stage',
    stage: 'search',
    note: `Просматриваю сохранённый исходник ${path}:${range.fromLine}–${toLine}`,
  });
  return true;
}
