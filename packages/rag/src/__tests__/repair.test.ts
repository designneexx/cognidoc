import { describe, expect, it } from 'vitest';
import {
  GAP_CLOSE,
  GAP_OPEN,
  missingGaps,
  resolveGaps,
  splitGaps,
  visibleLength,
  withSupplement,
} from '../chat/stages/repair';
import type { CorpusSource } from '../corpus/load';
import type { CorpusPage } from '../corpus/types';

/**
 * Заявка на недостающий код проверяется на том, что читатель никогда не должен
 * увидеть: служебный блок уходит из ответа, а строки за пределами файла не
 * превращаются в пустое чтение.
 */

function page(path: string): CorpusPage {
  return {
    path,
    title: path,
    summary: '',
    text: '',
    brief: '',
    nodes: [],
    capabilities: [],
    kind: 'page',
  };
}

function corpus(files: Record<string, string>, pages: CorpusPage[]): CorpusSource {
  const lines = (path: string): string[] => (files[path] ?? '').split('\n');

  return {
    pages,
    lines,
    slice: (path, from, to) =>
      lines(path)
        .slice(from - 1, to)
        .join('\n'),
  };
}

const DRAFT = 'Тело метода не приведено, поэтому цепочку не восстановить.';

function asked(body: string): string {
  return [body, '', GAP_OPEN, 'src/bench.ts:2-4', 'src/task.ts:7', GAP_CLOSE].join('\n');
}

describe('заявка на недостающий код', () => {
  it('отделяет блок от текста и разбирает адреса со строками', () => {
    const { body, gaps } = splitGaps(asked(DRAFT));

    expect(body).toBe(DRAFT);
    expect(gaps).toEqual([
      { path: 'src/bench.ts', fromLine: 2, toLine: 4 },
      { path: 'src/task.ts', fromLine: 7, toLine: 7 },
    ]);
  });

  it('считает заявкой и незакрытый блок: адреса не должны попасть в ответ', () => {
    const { body, gaps } = splitGaps(`${DRAFT}\n${GAP_OPEN}\nsrc/bench.ts:2-4\n`);

    expect(body).toBe(DRAFT);
    expect(gaps).toEqual([{ path: 'src/bench.ts', fromLine: 2, toLine: 4 }]);
  });

  it('принимает имя узла перед адресом', () => {
    const { gaps } = splitGaps(`${DRAFT}\n${GAP_OPEN}\nBench.run src/bench.ts:2-4\n${GAP_CLOSE}`);

    expect(gaps).toEqual([{ path: 'src/bench.ts', fromLine: 2, toLine: 4 }]);
  });

  it('оставляет текст как есть, когда заявки нет', () => {
    expect(splitGaps(` ${DRAFT} `)).toEqual({ body: DRAFT, gaps: [] });
  });

  it('придерживает хвост потока, пока он может оказаться маркером', () => {
    expect(visibleLength(`Ответ готов.${GAP_OPEN}`)).toBe('Ответ готов.'.length);
    expect(visibleLength('Ответ<<НЕ')).toBe('Ответ'.length);
    expect(visibleLength('Ответ')).toBe('Ответ'.length);
  });

  it('дописывает прочитанное и черновик к последнему сообщению', () => {
    const messages = withSupplement(
      [{ role: 'user', content: 'что делает run' }],
      'ПРОЧИТАНО: тело run',
      DRAFT,
    );

    expect(messages).toHaveLength(1);
    expect(messages[0]?.role).toBe('user');
    expect(messages[0]?.content).toContain('что делает run');
    expect(messages[0]?.content).toContain('ПРОЧИТАНО: тело run');
    expect(messages[0]?.content).toContain(DRAFT);
  });
});

describe('заявка, написанная прозой', () => {
  const target = 'test/add.test.ts';
  const files = { [target]: ['test("add", () => {', '  expect(1).toBe(1);', '});'].join('\n') };
  const source = corpus(files, [page(target), page('src/bench.ts')]);

  it('читает путь, названный рядом с «не приведено»', () => {
    const gaps = missingGaps({
      body: `Тело \`${target}\` в материалах не приведено.`,
      explicit: [],
      source,
      present: [],
    });

    expect(gaps).toEqual([{ path: target, fromLine: 1, toLine: Number.MAX_SAFE_INTEGER }]);
  });

  it('не трогает путь, который уже в разделе или уже дочитан', () => {
    const body = `Содержимое ${target} не показано.`;
    const explicit = [] as const;

    expect(missingGaps({ body, explicit: [...explicit], source, present: [target] })).toEqual([]);
  });

  it('не дублирует путь, для которого блок дал точный диапазон', () => {
    const gaps = missingGaps({
      body: `Содержимое ${target} не показано.`,
      explicit: [{ path: target, fromLine: 2, toLine: 3 }],
      source,
      present: [],
    });

    expect(gaps).toEqual([{ path: target, fromLine: 2, toLine: 3 }]);
  });

  it('без слов о нехватке путь — просто упоминание', () => {
    expect(missingGaps({ body: `Сравни с ${target}.`, explicit: [], source, present: [] })).toEqual(
      [],
    );
  });

  it('не дочитывает подтверждённый источник из другого абзаца из-за обрезанного файла', () => {
    const gaps = missingGaps({
      body: `Исходник ${target} обрезан.\n\nВ src/bench.ts определён запуск тестов.`,
      explicit: [],
      source,
      present: [],
    });
    expect(gaps.map((gap) => gap.path)).toEqual([target]);
  });
});

describe('чтение по заявке', () => {
  const files = {
    'src/bench.ts': ['export class Bench {', '  run() {', '    this.fn();', '  }', '}'].join('\n'),
  };

  it('читает участок только по существующему пути', () => {
    const source = corpus(files, [page('src/bench.ts')]);
    const resolved = resolveGaps({
      gaps: [
        { path: 'src/nope.ts', fromLine: 1, toLine: 2 },
        { path: 'src/bench.ts', fromLine: 2, toLine: 3 },
      ],
      source,
    });

    expect(resolved.paths).toEqual(['src/bench.ts']);
    expect(resolved.text).toContain('this.fn();');
    expect(resolved.text).toContain('src/bench.ts:2-3');
  });

  it('обрезает строки по фактической длине файла', () => {
    const source = corpus(files, [page('src/bench.ts')]);
    const resolved = resolveGaps({
      gaps: [{ path: 'src/bench.ts', fromLine: 4, toLine: 90 }],
      source,
    });

    expect(resolved.text).toContain('src/bench.ts:4-5');
    expect(resolved.text).toContain('}');
  });

  it('не отдаёт ничего, когда заявка не подтвердилась', () => {
    const source = corpus(files, [page('src/bench.ts')]);

    expect(
      resolveGaps({ gaps: [{ path: 'src/nope.ts', fromLine: 1, toLine: 2 }], source }),
    ).toEqual({ text: '', paths: [] });
  });

  it('держит потолок доп. чтения', () => {
    const source = corpus(files, [page('src/bench.ts')]);
    const resolved = resolveGaps({
      gaps: [{ path: 'src/bench.ts', fromLine: 1, toLine: 5 }],
      source,
      limit: 10,
    });

    expect(resolved.text).toContain('участок обрезан');
  });
});
