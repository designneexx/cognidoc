import { describe, expect, it } from 'vitest';
import { Citations } from '../chat/citations';
import {
  GAP_CLOSE,
  GAP_OPEN,
  missingGaps,
  nextRepair,
  repairResult,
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
    expect(resolved.unresolved).toBe(true);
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
    expect(resolved.unresolved).toBe(true);
    expect(resolved.reasons).toEqual([expect.stringContaining('за пределы доступного текста')]);
  });

  it('не отдаёт ничего, когда заявка не подтвердилась', () => {
    const source = corpus(files, [page('src/bench.ts')]);

    expect(
      resolveGaps({ gaps: [{ path: 'src/nope.ts', fromLine: 1, toLine: 2 }], source }),
    ).toEqual({
      text: '',
      paths: [],
      unresolved: true,
      reasons: [expect.stringContaining('нет в текущей выборке')],
    });
  });

  it('держит потолок доп. чтения', () => {
    const source = corpus(files, [page('src/bench.ts')]);
    const resolved = resolveGaps({
      gaps: [{ path: 'src/bench.ts', fromLine: 1, toLine: 5 }],
      source,
      limit: 10,
    });

    expect(resolved.text).toContain('участок обрезан');
    expect(resolved.unresolved).toBe(true);
    expect(resolved.reasons).toEqual([expect.stringContaining('лимит дополнительного чтения')]);
  });

  it.each([
    ['missing', 'не найден по корню проекта'],
    ['unreadable', 'не удалось прочитать'],
    ['empty', 'не содержит текста'],
  ] as const)(
    'объясняет недоступный исходник по фактическому статусу %s',
    (rawState, explanation) => {
      const source = corpus({}, [{ ...page('file.ts'), rawState }]);
      const resolved = resolveGaps({ source, gaps: [{ path: 'file.ts', fromLine: 1, toLine: 2 }] });
      expect(resolved.text).toBe('');
      expect(resolved.reasons).toEqual([expect.stringContaining(explanation)]);
    },
  );

  it('не выдаёт оборванную строку и служебную пометку за доступный исходник', () => {
    const source = corpus({ 'file.ts': 'const a = 1;\nconst b =\n…[исходник обрезан]' }, [
      { ...page('file.ts'), rawState: 'capped' },
    ]);
    const resolved = resolveGaps({ source, gaps: [{ path: 'file.ts', fromLine: 1, toLine: 3 }] });
    expect(resolved.text).toContain('const a = 1;');
    expect(resolved.text).not.toContain('const b');
    expect(resolved.text).not.toContain('исходник обрезан');
    expect(resolved.reasons).toEqual([expect.stringContaining('пределы сохранённого фрагмента')]);
  });

  it('учитывает разные причины один раз, не публикует содержимое отклонённых заявок', () => {
    const reasons = new Set<string>();
    const source = corpus(files, [page('src/bench.ts')]);
    const citations = new Citations();
    const { body } = nextRepair({
      citations,
      text: [
        'Частичный ответ',
        GAP_OPEN,
        'secret.ts:1234',
        'secret.ts:2345',
        'служебный текст',
        'src/bench.ts:8-1',
        GAP_CLOSE,
      ].join('\n'),
      source,
      reasons,
      present: [],
      proofs: [],
      canRead: true,
    });
    const result = repairResult(citations, reasons, false);
    expect(result.incomplete).toBe(true);
    expect(citations.verification.report()?.unresolved).toEqual([...reasons]);
    expect(reasons.size).toBe(3);
    const text = body;
    expect(text).toBe('Частичный ответ');
    const details = citations.verification.report()?.details;
    expect(details?.questions).toEqual([]);
    expect(details?.limits).toEqual(
      expect.arrayContaining([
        expect.stringContaining('разобрать адрес'),
        expect.stringContaining('нет в текущей выборке'),
        expect.stringContaining('некорректный диапазон'),
      ]),
    );
    expect(text + JSON.stringify(details)).not.toMatch(/secret|служебный текст|НЕ ХВАТАЕТ/);
  });

  it('отделяет лимит числа диапазонов от ошибки разбора и последнего запроса на новый код', () => {
    const reasons = new Set<string>();
    const source = corpus(files, [page('src/bench.ts')]);
    const citations = new Citations();
    nextRepair({
      citations,
      text: [GAP_OPEN, ...Array(7).fill('src/bench.ts:1'), GAP_CLOSE].join('\n'),
      source,
      reasons,
      present: [],
      proofs: [],
      canRead: false,
    });
    expect(citations.verification.report()?.details?.read).toEqual([
      { path: 'src/bench.ts', fromLine: 1, toLine: 1 },
    ]);
    expect([...reasons]).toEqual([
      expect.stringContaining('до 6 диапазонов'),
      expect.stringContaining('последнем черновике'),
    ]);
  });
});
