import { describe, expect, it } from 'vitest';
import type { RagConfig } from '../config';
import type { CorpusPage, CorpusSource } from '../corpus/types';
import type { CompleteParams, CompleteResult, Llm } from '../llm';
import { renderMaterial } from '../planner/render';
import { explicitPaths, resolveCorpusPath, resolveNewPath, selectFiles } from '../planner/select';

/**
 * Отбор файлов проверяется на том, ради чего его переписывали: путь, названный
 * в задаче человеком, — не предложение модели, а решение. Он разрешается до
 * вызова, остаётся при любом ответе модели и не заменяется лексическим
 * запасным вариантом. Обратная сторона — не угадывать: путь вне корпуса
 * и неоднозначный хвост остаются без выбора.
 */

const APP = 'packages/web-docs/src/App.tsx';
const STYLES = 'packages/web-docs/src/styles.css';

function page(path: string, text = 'приложение', raw = `// ${path}\n`): CorpusPage {
  return {
    path,
    title: path,
    summary: `назначение ${path}`,
    text,
    brief: text,
    raw,
    nodes: [],
    capabilities: [],
    kind: 'page',
  };
}

function sourceOf(pages: CorpusPage[]): CorpusSource {
  return { pages, lines: () => [], slice: () => '' };
}

function config(): RagConfig {
  return { routerModel: 'router', planPages: 12, maxUnitChars: 48_000 } as RagConfig;
}

/** Модель отбора: отвечает заданным JSON или падает. */
function selector(reply: () => string, stop: CompleteResult['stop'] = 'stop'): Llm {
  return {
    async complete(p: CompleteParams): Promise<string> {
      void p;

      return reply();
    },
    async completeFull(p: CompleteParams): Promise<CompleteResult> {
      return { text: await this.complete(p), stop };
    },
    async stream(p: CompleteParams): Promise<CompleteResult> {
      return { text: await this.complete(p), stop: 'stop' };
    },
  };
}

const EMPTY = JSON.stringify({ edit: [], read: [], missing: [] });

const PAGES = [
  page(APP),
  page(STYLES),
  page('packages/a/src/x.ts'),
  page('apps/a/src/x.ts'),
  page('src/other.ts'),
];

describe('разрешение явного пути', () => {
  it('приводит все три формы записи к одному пути корпуса', () => {
    for (const raw of [
      'packages\\web-docs\\src\\App.tsx',
      'packages/web-docs/src/App.tsx',
      'web-docs/src/App.tsx',
      '`packages/web-docs/src/App.tsx`',
      './packages/web-docs/src/App.tsx',
    ]) {
      expect(resolveCorpusPath(raw, PAGES)).toEqual({ path: APP });
    }
  });

  it('не сопоставляет по одному имени файла', () => {
    expect(resolveCorpusPath('App.tsx', PAGES)).toMatchObject({ reason: expect.any(String) });
  });

  it('не угадывает при неоднозначном хвосте', () => {
    // `a/src/x.ts` подходит и пакету packages/a, и apps/a.
    expect(resolveCorpusPath('a/src/x.ts', PAGES)).toMatchObject({ reason: expect.any(String) });
  });

  it('отказывает пути вне корпуса', () => {
    expect(resolveCorpusPath('src/nothing.tsx', PAGES)).toMatchObject({
      reason: expect.any(String),
    });
    expect(resolveCorpusPath('../../etc/passwd', PAGES)).toMatchObject({
      reason: expect.any(String),
    });
  });
});

describe('выбор файлов с явным путём', () => {
  it('оставляет явный путь, даже если модель выбрала другой файл', async () => {
    const result = await selectFiles({
      task: `packages\\web-docs\\src\\App.tsx сделай заголовок радужным`,
      source: sourceOf(PAGES),
      llm: selector(() => JSON.stringify({ edit: [STYLES], read: [], missing: [] })),
      config: config(),
    });

    expect(result.edit[0]).toBe(APP);
    expect(result.edit).toContain(STYLES);
  });

  it('оставляет явный путь, если модель вернула пустой выбор', async () => {
    const result = await selectFiles({
      task: 'в файле web-docs/src/App.tsx сделай заголовок радужным',
      source: sourceOf(PAGES),
      llm: selector(() => EMPTY),
      config: config(),
    });

    expect(result.edit).toEqual([APP]);
  });

  it('оставляет явный путь, если вызов модели завершился ошибкой', async () => {
    const result = await selectFiles({
      task: 'packages/web-docs/src/App.tsx: заголовок радужным',
      source: sourceOf(PAGES),
      llm: selector(() => {
        throw new Error('провайдер недоступен');
      }),
      config: config(),
    });

    expect(result.edit).toEqual([APP]);
  });

  it('не создаёт дублей при повторе одного пути', async () => {
    const result = await selectFiles({
      task: 'packages/web-docs/src/App.tsx и снова packages\\web-docs\\src\\App.tsx',
      source: sourceOf(PAGES),
      llm: selector(() => JSON.stringify({ edit: [APP], read: [], missing: [] })),
      config: config(),
    });

    expect(result.edit).toEqual([APP]);
  });

  it('не добавляет путь вне проекта и сообщает причину', async () => {
    const result = await selectFiles({
      task: 'поправь ../missing-file.tsx',
      source: sourceOf(PAGES),
      llm: selector(() => EMPTY),
      config: config(),
    });

    expect(result.edit).not.toContain('../missing-file.tsx');
    expect(result.create).not.toContain('../missing-file.tsx');
    expect(result.missing.join(' ')).toContain('missing-file.tsx');
  });

  it('не вытесняет явный путь лексическим запасным вариантом', async () => {
    // В тексте страниц есть «приложение», и лексика нашла бы их, но задача
    // называет конкретный файл — запасной вариант не должен разбавить выбор.
    const result = await selectFiles({
      task: 'приложение: web-docs/src/App.tsx сделай заголовок радужным',
      source: sourceOf(PAGES),
      llm: selector(() => EMPTY),
      config: config(),
    });

    expect(result.edit).toEqual([APP]);
  });

  it('подсказывает модели область правки, когда путь назван в задаче', async () => {
    const prompts: string[] = [];

    await selectFiles({
      task: 'в packages/web-docs/src/App.tsx сделай заголовок радужным',
      source: sourceOf(PAGES),
      llm: {
        async complete(p: CompleteParams): Promise<string> {
          prompts.push(p.messages.map((message) => message.content).join('\n'));

          return EMPTY;
        },
        async completeFull(p: CompleteParams): Promise<CompleteResult> {
          return { text: await this.complete(p), stop: 'stop' };
        },
        async stream(p: CompleteParams): Promise<CompleteResult> {
          return { text: await this.complete(p), stop: 'stop' };
        },
      },
      config: config(),
    });

    // Область — подсказка, а не запрет: модель видит, откуда она, и должна
    // обосновать файл из чужого пакета, а не перечислять похожее по описанию.
    expect(prompts[0]).toContain('ОБЛАСТЬ ПРАВКИ');
    expect(prompts[0]).toContain('packages/web-docs');
  });
});

describe('обычный запрос без явного пути', () => {
  it('сохраняет выбор модели', async () => {
    const result = await selectFiles({
      task: 'добавь заголовок в шапку',
      source: sourceOf(PAGES),
      llm: selector(() => JSON.stringify({ edit: [STYLES], read: [APP], missing: [] })),
      config: config(),
    });

    expect(result.edit).toEqual([STYLES]);
    expect(result.read).toEqual([APP]);
  });

  it('сохраняет лексический запасной вариант при сильном совпадении', async () => {
    // «styles» есть в пути и названии файла — это уверенное совпадение,
    // ради которого запасной вариант и существует.
    const result = await selectFiles({
      task: 'styles',
      source: sourceOf(PAGES),
      llm: selector(() => EMPTY),
      config: config(),
    });

    expect(result.edit).toContain(STYLES);
    expect(result.missing.join(' ')).toContain('по словам задачи');
  });

  it('не принимает синтаксически корректный, но оборванный ответ отбора', async () => {
    const result = await selectFiles({
      task: 'styles',
      source: sourceOf(PAGES),
      llm: selector(() => JSON.stringify({ edit: [APP], read: [], missing: [] }), 'length'),
      config: config(),
    });

    expect(result.edit).toEqual([STYLES]);
    expect(result.missing.join(' ')).toContain('по словам задачи');
  });

  it('не подставляет файлы по одному слабому совпадению в описании', async () => {
    // Слово есть только в тексте-описании (вес 1). Это не основание выбирать
    // файл: так в план попадали части с похожим назначением из чужих пакетов.
    const result = await selectFiles({
      task: 'приложение',
      source: sourceOf(PAGES),
      llm: selector(() => EMPTY),
      config: config(),
    });

    expect(result.edit).toEqual([]);
    expect(result.missing.join(' ')).toContain('не удалось определить');
  });

  it('не подставляет файлы, если модель сказала, чего ей не хватает', async () => {
    const result = await selectFiles({
      task: 'styles',
      source: sourceOf(PAGES),
      llm: selector(() => JSON.stringify({ edit: [], read: [], missing: ['не вижу, где менять'] })),
      config: config(),
    });

    expect(result.edit).toEqual([]);
    expect(result.missing.join(' ')).toContain('не вижу, где менять');
  });

  it('ограничивает запасной вариант: не больше четырёх файлов', async () => {
    const many = Array.from({ length: 10 }, (_, index) => page(`packages/a/src/part${index}.ts`));
    const result = await selectFiles({
      task: 'packages/a/src/part',
      source: sourceOf(many),
      llm: selector(() => JSON.stringify({ edit: [], read: [], missing: [] })),
      config: { ...config(), planPages: 12 } as RagConfig,
    });

    expect(result.edit.length).toBeLessThanOrEqual(4);
  });
});

describe('передача в материал', () => {
  it('канонический путь доходит до подготовки материала как файл для изменения', async () => {
    const styled = page(STYLES, 'стили', '.title { color: red }\n');

    const selection = await selectFiles({
      task: 'packages\\web-docs\\src\\styles.css: сделай заголовок радужным',
      source: sourceOf([page(APP), styled]),
      llm: selector(() => EMPTY),
      config: config(),
    });

    const material = renderMaterial(sourceOf([page(APP), styled]), selection, 20_000, config());

    expect(selection.edit).toEqual([STYLES]);
    expect(material.files.map((file) => file.path)).toContain(STYLES);
    expect(material.files.find((file) => file.path === STYLES)?.text).toContain(
      '.title { color: red }',
    );
  });
});

describe('explicitPaths отдельно', () => {
  it('возвращает пути в порядке появления', () => {
    const found = explicitPaths('сначала packages/a/src/x.ts, потом web-docs/src/App.tsx', PAGES);

    expect(found.edit).toEqual(['packages/a/src/x.ts', APP]);
  });
});

describe('новые файлы в отборе', () => {
  const NEW = 'packages/web-docs/src/components/CustomSelect.tsx';

  it('явный путь, которого нет в корпусе, становится целью создания', () => {
    const found = explicitPaths(`Замени select в ${NEW} на кастомный`, PAGES);

    expect(found.edit).toEqual([]);
    expect(found.create).toEqual([NEW]);
    expect(found.missing).toEqual([]);
  });

  it('неоднозначный хвост не превращается в новый файл', () => {
    // `apps/a/src/x.ts` и `packages/a/src/x.ts` оканчиваются одинаково:
    // подставить один из них или создать третий — одинаково неверно.
    const found = explicitPaths('правка в a/src/x.ts', PAGES);

    expect(found.create).toEqual([]);
    expect(found.missing[0]).toContain('неоднозначно');
  });

  it('модель может назвать новый файл в create', async () => {
    const selection = await selectFiles({
      task: 'добавь компонент',
      source: sourceOf(PAGES),
      llm: selector(() => JSON.stringify({ create: [NEW] })),
      config: config(),
    });

    expect(selection.create).toEqual([NEW]);
    expect(selection.edit).toEqual([]);
  });

  it('новый путь, названный моделью в edit, не теряется', async () => {
    const selection = await selectFiles({
      task: 'добавь компонент',
      source: sourceOf(PAGES),
      llm: selector(() => JSON.stringify({ edit: [NEW] })),
      config: config(),
    });

    expect(selection.edit).toEqual([]);
    expect(selection.create).toEqual([NEW]);
  });

  it('существующий путь в create остаётся обычной правкой', async () => {
    const selection = await selectFiles({
      task: 'правка',
      source: sourceOf(PAGES),
      llm: selector(() => JSON.stringify({ create: [APP] })),
      config: config(),
    });

    expect(selection.edit).toEqual([APP]);
    expect(selection.create).toEqual([]);
  });

  it('новый файл доходит до материала без исходника', async () => {
    const selection = await selectFiles({
      task: 'добавь компонент',
      source: sourceOf(PAGES),
      llm: selector(() => JSON.stringify({ create: [NEW] })),
      config: config(),
    });

    const material = renderMaterial(sourceOf(PAGES), selection, 20_000, config());

    expect(material.creates.join('\n')).toContain(NEW);
    expect(material.creates.join('\n')).toContain('НОВЫЙ ФАЙЛ');
    // Исходника у нового файла нет и быть не может.
    expect(material.files.some((file) => file.path === NEW)).toBe(false);
  });

  it('отказывает абсолютным путям, выходам за корень и именам без пути', () => {
    for (const raw of ['C:\\tmp\\x.ts', '/etc/x.ts', 'src/../../x.ts', 'App.tsx']) {
      const resolved = resolveNewPath(raw);

      expect('reason' in resolved).toBe(true);
    }
  });
});
