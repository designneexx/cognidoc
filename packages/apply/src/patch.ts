import type { Operation } from './schema';

/**
 * Правка фрагментом: найти участок в текущем тексте и заменить его.
 *
 * Полная запись файла требует, чтобы модель видела файл целиком и повторила
 * его без ошибок. На крупном файле это невозможно: он не влезает ни во вход,
 * ни в ответ, а обрезанный текст, записанный поверх настоящего, уничтожает
 * хвост. Фрагмент снимает оба ограничения — он мал в ответе и точен по смыслу:
 * модель называет ровно тот участок, который меняет.
 *
 * Применение строгое намеренно. Фрагмент, которого нет в файле, или который
 * встречается дважды, — это не «почти сработало», а отказ: замена не того
 * участка портит код молча. Поэтому обе ситуации возвращают причину, а не
 * ближайшее совпадение.
 */

export type PatchOutcome = { ok: true; text: string } | { ok: false; reason: string };

type Span = { start: number; end: number };
type Line = { text: string; start: number; end: number };

const LF = '\n';

/** Поиск идёт по концам строк в LF: иначе CRLF-файл не совпадёт с ответом модели. */
function toLf(text: string): string {
  return text.split('\r\n').join(LF);
}

function eolOf(text: string): string {
  return text.includes('\r\n') ? '\r\n' : LF;
}

function linesWithOffsets(text: string): Line[] {
  const lines: Line[] = [];
  let start = 0;

  for (const line of text.split(LF)) {
    lines.push({ text: line, start, end: start + line.length });
    start += line.length + 1;
  }

  return lines;
}

/** Все вхождения подстроки: их число и решает, однозначна ли правка. */
function occurrences(text: string, needle: string): number[] {
  const found: number[] = [];
  let from = text.indexOf(needle);

  while (from !== -1) {
    found.push(from);
    from = text.indexOf(needle, from + 1);
  }

  return found;
}

/** Пустые строки по краям — не часть якоря: они приходят от разметки ответа. */
function withoutBlankEdges(lines: string[]): string[] {
  const first = lines.findIndex((line) => line.trim().length > 0);
  if (first === -1) return [];

  let last = lines.length - 1;
  while (last > first && (lines[last] ?? '').trim().length === 0) last -= 1;

  return lines.slice(first, last + 1);
}

/**
 * Поиск без учёта ведущих пробелов.
 *
 * Модель регулярно переотступает фрагмент — особенно после того, как видела
 * его в контексте с другим отступом. Сравнение по обрезанным строкам находит
 * тот же участок, а заменяем мы его целиком, поэтому отступ берётся из файла,
 * а не из ответа.
 */
function locateLoose(text: string, needle: string): Span[] {
  const hay = linesWithOffsets(text);
  const need = withoutBlankEdges(needle.split(LF)).map((line) => line.trim());
  const spans: Span[] = [];
  if (need.length === 0) return spans;

  for (let index = 0; index + need.length <= hay.length; index++) {
    if (!matchesAt(hay, index, need)) continue;

    const first = hay[index];
    const last = hay[index + need.length - 1];
    if (first && last) spans.push({ start: first.start, end: last.end });
  }

  return spans;
}

function matchesAt(hay: Line[], index: number, need: string[]): boolean {
  return need.every((line, offset) => (hay[index + offset]?.text ?? '').trim() === line);
}

/**
 * Применяет правку к тексту.
 *
 * Сначала точное совпадение, потом — по строкам без отступов. Порядок важен:
 * точный поиск не может зацепить соседний участок, похожий по содержимому.
 */
export function applyPatch(before: string, find: string, replace: string): PatchOutcome {
  const needle = withoutBlankEdges(toLf(find).split(LF)).join(LF);
  if (needle.trim().length === 0) return { ok: false, reason: 'фрагмент для поиска пуст' };

  const hay = toLf(before);
  const exact = occurrences(hay, needle).map((at) => ({ start: at, end: at + needle.length }));
  const spans = exact.length > 0 ? exact : locateLoose(hay, needle);

  if (spans.length === 0) return { ok: false, reason: 'фрагмент не найден в текущем файле' };
  if (spans.length > 1) {
    return { ok: false, reason: `фрагмент встречается ${spans.length} раз — нужен более широкий` };
  }

  const span = spans[0];
  if (!span) return { ok: false, reason: 'фрагмент не найден в текущем файле' };

  const patched = hay.slice(0, span.start) + toLf(replace) + hay.slice(span.end);
  const restored = eolOf(before) === '\r\n' ? patched.split(LF).join('\r\n') : patched;

  return { ok: true, text: restored };
}

/**
 * Одна точка правды для показа и записи.
 *
 * Показ diff и команда применения обязаны считать одинаково: иначе человек
 * подтверждает одно, а на диск ложится другое.
 */
export function applyToText(operation: Operation, before: string): PatchOutcome {
  if (operation.op === 'write') return { ok: true, text: operation.content };
  if (operation.op === 'patch') return applyPatch(before, operation.find, operation.replace);

  return { ok: false, reason: `операция ${operation.op} не меняет текст файла` };
}
