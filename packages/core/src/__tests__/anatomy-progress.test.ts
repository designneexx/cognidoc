import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SyntaxEntity } from '../syntax/entities';
import { clampUnits } from '../system/io/logger';
import { runAnatomist, type Discovered } from '../system/orchestration/anatomy';
import type { FileRepresentation } from '../types';

/**
 * Учёт работ в фазе 8 проверяется по счётчику, а не по логу.
 *
 * Прежде работа засчитывалась дважды: отдельный `itemDone` на расхождение
 * частей и ещё один — на саму сущность. Счётчик обгонял собственный итог,
 * и в журнале это выглядело как «128% фазы». Здесь проверяется, что на одно
 * представление приходится ровно одно завершение.
 */

vi.mock('../system/io/logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../system/io/logger')>();

  return {
    ...actual,
    itemStarted: vi.fn(),
    itemDone: vi.fn(),
    itemFailed: vi.fn(),
    warn: vi.fn(),
  };
});

vi.mock('../authors/types', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../authors/types')>();

  // Пустой ответ: обе части «не получены», то есть все сущности без описаний.
  // Именно этот случай раньше давал и `warn`, и лишний `itemDone`.
  return { ...actual, consultOrFallback: vi.fn(async () => ({})) };
});

const { itemDone, itemFailed } = await import('../system/io/logger');

function representation(relPaths: string[]): FileRepresentation {
  return {
    componentId: relPaths.join(','),
    relPaths,
    title: relPaths.join(', '),
    purpose: 'часть',
    responsibilities: [],
    entities: [],
    claims: [],
    confidence: 1,
    openQuestions: [],
  } as FileRepresentation;
}

const ENTITY: SyntaxEntity = {
  relPath: 'a.ts',
  key: 'run@1',
  name: 'run',
  kind: 'функция',
  fromLine: 1,
  toLine: 1,
  declaration: 'function run',
  snippet: 'function run() {}',
  incomplete: false,
};

function inputOf(discovered: Discovered[]) {
  return {
    representations: new Map(),
    being: { files: [{ id: '1', relPath: 'a.ts', ext: '.ts' }] } as never,
    store: { load: () => ({ content: 'function run() {}', lineCount: 1 }) } as never,
    graph: { dependencies: new Map(), dependents: new Map() } as never,
    fileById: new Map(),
    syntax: { get: () => ({ status: 'ok', decls: [], imports: [], errors: [] }) } as never,
    discovered,
    presupposesOf: () => ({ presupposes: [], placement: '' }),
    capabilities: [],
    contexts: new Map(),
  };
}

describe('учёт работ в фазе 8', () => {
  beforeEach(() => {
    vi.mocked(itemDone).mockClear();
    vi.mocked(itemFailed).mockClear();
  });

  it('засчитывает каждое представление один раз', async () => {
    const withEntities: Discovered = {
      representation: representation(['a.ts']),
      entities: [ENTITY],
      what: 'a.ts',
    };
    const empty: Discovered = {
      representation: representation(['b.ts']),
      entities: [],
      what: 'b.ts',
    };

    await runAnatomist({ config: { concurrency: 2 } } as never, inputOf([withEntities, empty]));

    expect(itemDone).toHaveBeenCalledTimes(2);
    expect(itemFailed).not.toHaveBeenCalled();
  });

  it('не засчитывает представление дважды из-за расхождения частей', async () => {
    const item: Discovered = {
      representation: representation(['a.ts']),
      entities: [ENTITY],
      what: 'a.ts',
    };

    await runAnatomist({ config: { concurrency: 1 } } as never, inputOf([item]));

    // Пустой ответ модели — это и есть расхождение частей: описаний нет.
    expect(itemDone).toHaveBeenCalledTimes(1);
  });
});

describe('счётчик не обгоняет итог', () => {
  it('обрезает превышение', () => {
    expect(clampUnits(371, 289)).toBe(289);
  });

  it('не трогает нормальные значения', () => {
    expect(clampUnits(3, 4)).toBe(3);
  });

  it('без итога оставляет как есть', () => {
    expect(clampUnits(5, 0)).toBe(5);
  });
});
