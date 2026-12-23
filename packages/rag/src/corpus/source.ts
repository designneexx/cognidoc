import { readFileSync } from 'node:fs';
import { estimateCodeLines } from '@cognidoc/contracts';
import { join } from 'pathe';
import type { CorpusPage, SourceStatus } from './types';

/**
 * Чтение исходника с исходом, а не только с текстом.
 *
 * Пустая строка прежде означала сразу три разные вещи: файла нет, файл пуст,
 * файл не читается. Решение по ним принять нельзя, а модель, получив пустоту,
 * отвечает «в материалах тела метода нет» — то есть выдаёт сбой чтения за
 * свойство проекта. Статус отделяет одно от другого.
 */

/** Потолок на исходник: один минифицированный файл иначе съедает весь контекст. */
export const MAX_SOURCE_CHARS = 40_000;

export type SourceRead = {
  text: string;
  status: SourceStatus;
  /** Код ошибки для stderr: в контекст модели он не идёт. */
  reason?: string;
};

export type SourceCache = Map<string, SourceRead>;

/** Размер отрывка и описания страницы ничего не говорит о длине исходника. */
export function readingSource(page: CorpusPage) {
  const state = page.rawState ?? 'ok';
  const raw = page.raw;
  const codeLines =
    page.codeLines ??
    (state === 'empty'
      ? 0
      : state === 'ok' && page.rawMode !== 'fragment' && raw !== undefined
        ? estimateCodeLines(raw, page.path)
        : undefined);
  return { state, chars: raw?.length ?? 0, codeLines };
}

/** Сохраняем объём оригинала до замены raw срезом. Getter исходника вызывается один раз. */
export function sourceFragment(page: CorpusPage, raw: string): CorpusPage {
  const original = { ...page };
  return {
    ...original,
    codeLines: readingSource(original).codeLines,
    raw,
    rawState: 'ok',
    rawMode: 'fragment',
  };
}

/** Читает исходник один раз на путь и запоминает не только текст, но и исход чтения. */
export function readSource(
  projectDir: string,
  relPath: string,
  cache: SourceCache,
  maxChars = MAX_SOURCE_CHARS,
): SourceRead {
  const cached = cache.get(relPath);
  if (cached) return cached;

  const read = readFresh(projectDir, relPath, maxChars);
  cache.set(relPath, read);

  if (read.status === 'missing' || read.status === 'unreadable') {
    process.stderr.write(
      `[вики] исходник не прочитан: ${relPath} (${read.status}${read.reason ? `: ${read.reason}` : ''})\n`,
    );
  }

  return read;
}

function readFresh(projectDir: string, relPath: string, maxChars: number): SourceRead {
  let text: string;

  try {
    text = readFileSync(join(projectDir, relPath), 'utf8');
  } catch (error) {
    return failure(error);
  }

  if (text.length === 0) return { text: '', status: 'empty' };

  if (text.length > maxChars) {
    return { text: `${text.slice(0, maxChars)}\n…[исходник обрезан]`, status: 'capped' };
  }

  return { text, status: 'ok' };
}

/** `ENOENT` — файла нет; всё остальное — файл есть, но не читается. */
function failure(error: unknown): SourceRead {
  const code =
    typeof error === 'object' && error !== null && 'code' in error
      ? String((error as { code?: unknown }).code)
      : 'unknown';

  return { text: '', status: code === 'ENOENT' ? 'missing' : 'unreadable', reason: code };
}

/**
 * Пометка для материала модели.
 *
 * Формулировка отделяет состояние чтения от вывода о проекте: «файл не найден
 * по корню» — сбой инфраструктуры, и модель обязана сказать именно так.
 * У `capped` пометки нет: обрезка уже стоит в самом тексте исходника.
 */
export function sourceNotice(relPath: string, status: SourceStatus | undefined): string {
  switch (status) {
    case 'missing':
      return `ИСХОДНИК НЕДОСТУПЕН: файл \`${relPath}\` не найден по корню проекта. Это сбой чтения, а не отсутствие кода в проекте.`;
    case 'unreadable':
      return `ИСХОДНИК НЕДОСТУПЕН: файл \`${relPath}\` не удалось прочитать. Это сбой чтения, а не отсутствие кода в проекте.`;
    case 'empty':
      return `ИСХОДНИК ПУСТ: файл \`${relPath}\` существует, но не содержит текста.`;
    default:
      return '';
  }
}
