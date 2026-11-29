import type { CorpusPage } from '../corpus/types';

/**
 * Реестр прочитанного за разбор.
 *
 * Раздел пишется отдельным вызовом и видит только свой набор единиц. Прежде
 * он делал из этого вывод о проекте: «исходник недоступен» — о файле, который
 * был разобран двумя разделами выше. Реестр отделяет три разных факта:
 * в этом разделе приведено, в разборе доступно, не читается вовсе.
 */

export type SourceLedger = {
  /** Что доступно в разборе: путь и полнота. */
  available: { path: string; mode: 'full' | 'fragment' }[];
  /** Чего в разборе нет, с причиной. */
  unavailable: { path: string; reason: string }[];
};

/** Потолок записи: реестр — справка, а не второй материал. */
const MAX_ENTRIES = 12;

function reasonOf(page: CorpusPage): string {
  if (page.rawState === 'missing') return 'файл не найден';
  if (page.rawState === 'unreadable') return 'файл не читается';
  if (page.rawState === 'empty') return 'файл пуст';

  return 'не читался';
}

/** Реестр по собранному материалу: только страницы, у которых есть файл. */
export function sourceLedger(pages: CorpusPage[]): SourceLedger {
  const available: SourceLedger['available'] = [];
  const unavailable: SourceLedger['unavailable'] = [];

  for (const page of pages) {
    if (page.kind !== 'page') continue;

    if (page.raw && page.raw.trim().length > 0) {
      available.push({ path: page.path, mode: page.rawMode ?? 'full' });
    } else {
      unavailable.push({ path: page.path, reason: reasonOf(page) });
    }
  }

  return { available: available.slice(0, MAX_ENTRIES), unavailable: unavailable.slice(0, MAX_ENTRIES) };
}

/** Текст реестра для раздела: две строки, обе — факт о разборе, а не о проекте. */
export function renderLedger(ledger: SourceLedger): string {
  const modes = { full: 'целиком', fragment: 'фрагмент' } as const;

  const available = ledger.available
    .map((item) => `${item.path} (${modes[item.mode]})`)
    .join(', ');

  const unavailable = ledger.unavailable.map((item) => `${item.path} — ${item.reason}`).join(', ');

  return [
    available ? `В РАЗБОРЕ ЕСТЬ ИСХОДНИК: ${available}` : '',
    unavailable ? `В РАЗБОРЕ НЕТ ИСХОДНИКА: ${unavailable}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}
