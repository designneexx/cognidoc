import { describe, expect, it } from 'vitest';
import { renderLedger, sourceLedger } from '../chat/ledger';
import type { CorpusPage } from '../corpus/types';

/**
 * Реестр отделяет три факта друг от друга: что приведено в разделе, что есть
 * в разборе и что не читается. Проверяются ровно они, без модели.
 */

function page(
  path: string,
  options: { raw?: string; rawState?: CorpusPage['rawState']; rawMode?: 'full' | 'fragment'; kind?: CorpusPage['kind'] } = {},
): CorpusPage {
  return {
    path,
    title: path,
    summary: '',
    text: `описание ${path}`,
    brief: '',
    nodes: [],
    capabilities: [],
    kind: options.kind ?? 'page',
    ...(options.raw !== undefined ? { raw: options.raw } : {}),
    ...(options.rawState ? { rawState: options.rawState } : {}),
    ...(options.rawMode ? { rawMode: options.rawMode } : {}),
  };
}

describe('реестр прочитанного', () => {
  it('разделяет полный исходник, фрагмент и отсутствие', () => {
    const ledger = sourceLedger([
      page('src/bench.ts', { raw: 'class Bench {}', rawState: 'ok' }),
      page('src/task.ts', { raw: 'run() {}', rawState: 'ok', rawMode: 'fragment' }),
      page('src/types.ts', { raw: '', rawState: 'missing' }),
    ]);

    expect(ledger.available).toEqual([
      { path: 'src/bench.ts', mode: 'full' },
      { path: 'src/task.ts', mode: 'fragment' },
    ]);
    expect(ledger.unavailable).toEqual([{ path: 'src/types.ts', reason: 'файл не найден' }]);
  });

  it('не берёт обзор и возможности: у них нет файла', () => {
    const ledger = sourceLedger([
      page('возможность: запуск', { kind: 'category' }),
      page('Обзор проекта', { kind: 'overview' }),
    ]);

    expect(ledger.available).toEqual([]);
    expect(ledger.unavailable).toEqual([]);
  });

  it('печатает обе строки так, что видно полноту', () => {
    const text = renderLedger({
      available: [
        { path: 'src/bench.ts', mode: 'full' },
        { path: 'src/task.ts', mode: 'fragment' },
      ],
      unavailable: [{ path: 'src/types.ts', reason: 'файл не найден' }],
    });

    expect(text).toContain('В РАЗБОРЕ ЕСТЬ ИСХОДНИК: src/bench.ts (целиком), src/task.ts (фрагмент)');
    expect(text).toContain('В РАЗБОРЕ НЕТ ИСХОДНИКА: src/types.ts — файл не найден');
  });

  it('пустой реестр не печатает пустых строк', () => {
    expect(renderLedger({ available: [], unavailable: [] })).toBe('');
  });
});
