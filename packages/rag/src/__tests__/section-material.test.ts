import { describe, expect, it } from 'vitest';
import { materialOf, renderSectionMaterial } from '../chat/stages/sections';
import { createState, pinPage, takePage } from '../chat/state';
import type { CorpusSource } from '../corpus/load';
import type { CorpusPage } from '../corpus/types';
import type { RagConfig } from '../config';
import { buildCorpusMap } from '../retrieve/map';

/**
 * Раздел — отдельный вызов со своим набором единиц. Здесь проверяется, что
 * названное в вопросе не вытесняется попаданиями раздела и что материал
 * честно сообщает, что в нём приведено, а что нет.
 */

function page(path: string, text: string, raw?: string): CorpusPage {
  return {
    path,
    title: path,
    summary: `назначение ${path}`,
    text,
    brief: '',
    ...(raw !== undefined ? { raw, rawState: 'ok' as const } : {}),
    nodes: [],
    capabilities: [],
    kind: 'page',
  };
}

function source(pages: CorpusPage[]): CorpusSource {
  return { pages, lines: () => [], slice: () => '' };
}

function config(overrides: Record<string, unknown> = {}): RagConfig {
  return { maxUnitChars: 8_000, ...overrides } as RagConfig;
}

const SECTION = {
  title: 'Измерение',
  question: 'как измеряется задача',
  why: 'зачем',
  queries: ['проверка'],
};

describe('материал раздела', () => {
  it('закреплённая единица попадает в каждый раздел, даже если свои попадания заняли лимит', () => {
    const own = Array.from({ length: 6 }, (_, index) => page(`src/own${index}.ts`, 'проверка'));
    const pinned = page('src/task.ts', 'задача', 'export class Task {}');
    const pages = [pinned, ...own];

    const state = createState({
      question: 'Восстанови цепочку Bench.run() и Task.run()',
      ask: 'Bench.run Task.run',
      normalised: false,
      maxSectionPages: 3,
    });
    takePage(state, pinned, 10);
    pinPage(state, 'src/task.ts');

    const chosen = materialOf({ section: SECTION, state, source: source(pages), map: buildCorpusMap(pages) });

    expect(chosen[0]?.path).toBe('src/task.ts');
    expect(chosen).toHaveLength(3);
  });

  it('без закрепления порядок прежний: сначала попадания раздела', () => {
    const own = Array.from({ length: 4 }, (_, index) => page(`src/own${index}.ts`, 'проверка'));
    const other = page('src/other.ts', 'задача');

    const state = createState({
      question: 'как измеряется задача',
      ask: 'как измеряется задача',
      normalised: false,
      maxSectionPages: 3,
    });
    takePage(state, other, 1);

    const chosen = materialOf({
      section: SECTION,
      state,
      source: source([other, ...own]),
      map: buildCorpusMap([other, ...own]),
    });

    expect(chosen[0]?.path).not.toBe('src/other.ts');
  });

  it('расширяет окно раздела, который говорит о тестах', () => {
    /**
     * Перечисление проверок требует единиц больше, чем вывод: прежде раздел
     * получал те же пять страниц, что и раздел про архитектуру, и сообщал,
     * что остальных тестов в материалах нет.
     */
    const pages = Array.from({ length: 10 }, (_, index) =>
      page(`test/case${index}.test.ts`, 'проверка'),
    );
    const state = createState({
      question: 'какие тесты проверяют',
      ask: 'какие тесты проверяют',
      normalised: false,
      maxSectionPages: 3,
    });

    for (const item of pages) takePage(state, item, 1);

    const plain = materialOf({
      section: { title: 'Измерение', question: 'как измеряется задача', why: '', queries: [] },
      state,
      source: source(pages),
      map: buildCorpusMap(pages),
    });
    const tests = materialOf({
      section: { title: 'Проверки', question: 'какие тесты проверяют ошибки', why: '', queries: [] },
      state,
      source: source(pages),
      map: buildCorpusMap(pages),
    });

    expect(plain).toHaveLength(3);
    expect(tests).toHaveLength(6);
  });
});

describe('доступность исходника в разделе', () => {
  it('перечисляет, что приведено, а что нет', () => {
    const withSource = page('src/task.ts', 'задача', 'export class Task { run() {} }');
    const withoutSource: CorpusPage = {
      ...page('src/bench.ts', 'бенчмарк'),
      raw: '',
      rawState: 'missing',
    };

    const { text } = renderSectionMaterial([withSource, withoutSource], 20_000, config());

    expect(text).toContain('ИСХОДНИК ПРИВЕДЁН: src/task.ts');
    expect(text).toContain('ИСХОДНИК НЕ ПРИВЕДЁН В ЭТОМ РАЗДЕЛЕ: src/bench.ts');
    expect(text).toContain('ИСХОДНИК НЕДОСТУПЕН');
  });

  it('ставит реестр разбора выше набора раздела', () => {
    const withSource = page('src/task.ts', 'задача', 'export class Task {}');
    const ledger = {
      available: [{ path: 'src/bench.ts' as const, mode: 'full' as const }],
      unavailable: [],
    };

    const { text } = renderSectionMaterial([withSource], 20_000, config(), ledger);

    expect(text.indexOf('В РАЗБОРЕ ЕСТЬ ИСХОДНИК')).toBe(0);
    expect(text).toContain('ИСХОДНИК ПРИВЕДЁН: src/task.ts');
  });
});
