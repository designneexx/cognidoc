import { describe, expect, it } from 'vitest';
import type { ChatEvent } from '../chat/events';
import { runChat } from '../chat/session';
import { checkSufficiency } from '../chat/stages/gate';
import { writeSingle } from '../chat/stages/write';
import { createState } from '../chat/state';
import type { CorpusSource } from '../corpus/load';
import type { CorpusPage } from '../corpus/types';
import { INCOMPLETE_RESPONSE_WARNING, IncompleteResponseError, type Llm } from '../llm';
import { buildCorpusMap } from '../retrieve/map';

/**
 * Разговор проверяется по тому, ради чего он написан: видно, что система
 * делает, и ответ приходит потоком, а не после долгой паузы.
 *
 * Заглушка модели отвечает по роли, которую видно из системного промпта.
 * Это единственный способ проверить порядок шагов: настоящая модель
 * недетерминирована, а порядок — то, что здесь важно.
 */

function page(path: string, text: string, capabilities: string[] = []): CorpusPage {
  return {
    path,
    title: path,
    summary: `назначение ${path}`,
    text,
    brief: `кратко ${path}`,
    nodes: [],
    capabilities,
    kind: 'page',
  };
}

function source(pages: CorpusPage[]): CorpusSource {
  return { pages, lines: () => [], slice: () => '' };
}

function config(overrides: Record<string, unknown> = {}): never {
  return {
    heavyModel: 'heavy',
    answerModel: 'answer',
    routerModel: 'router',
    contextCharBudget: 20_000,
    fastContextChars: 12_000,
    maxUnitChars: 8_000,
    maxPages: 6,
    deepUnitsPerSection: 3,
    deepQuestionChars: 12_000,
    historyTurns: 4,
    mapCapabilities: 10,
    maxRounds: 2,
    gateBriefs: 10,
    sectionsMinPages: 4,
    ...overrides,
  } as never;
}

type Handlers = {
  plan?: () => string;
  gate?: () => string;
  sections?: () => string;
  answer?: (onDelta: (text: string) => void) => string;
  section?: () => string;
  summary?: () => string;
};

/** Заглушка по ролям: роль узнаётся по системному промпту. */
function stubLlm(handlers: Handlers = {}): Llm & { roles: string[]; sent: string[] } {
  const roles: string[] = [];
  const sent: string[] = [];

  return {
    roles,
    sent,
    async completeFull(params): Promise<{ text: string; stop: 'stop' }> {
      return { text: await this.complete(params), stop: 'stop' };
    },
    async complete(params): Promise<string> {
      const system = params.messages[0]?.content ?? '';
      sent.push(params.messages.map((message) => message.content).join('\n'));

      if (system.includes('поисковые запросы')) {
        roles.push('plan');
        return (
          handlers.plan?.() ??
          JSON.stringify({
            queries: ['проверка доказательств'],
            expects: 'fact',
            expectsLong: false,
          })
        );
      }

      if (system.includes('хватает ли материала')) {
        roles.push('gate');
        return handlers.gate?.() ?? JSON.stringify({ enough: true, missing: [] });
      }

      if (system.includes('методолог')) {
        roles.push('sections');
        return (
          handlers.sections?.() ??
          JSON.stringify({
            thesis: 'тезис',
            sections: [
              { title: 'Раздел', question: 'вопрос', why: 'зачем', queries: ['проверка'] },
            ],
          })
        );
      }

      if (system.includes('один раздел ответа')) {
        roles.push('section');
        return handlers.section?.() ?? 'раздел';
      }

      if (system.includes('краткую сводку разбора')) {
        roles.push('summary');
        return handlers.summary?.() ?? 'сводка';
      }

      roles.push('compress');
      return 'сжатый вопрос';
    },
    async stream(params, onDelta): Promise<{ text: string; stop: 'stop' }> {
      const system = params.messages[0]?.content ?? '';
      sent.push(params.messages.map((message) => message.content).join('\n'));

      if (system.includes('один раздел ответа')) {
        roles.push('section');
        const text = handlers.section?.() ?? 'раздел';
        onDelta(text);

        return { text, stop: 'stop' };
      }

      roles.push('answer');
      const text = handlers.answer?.(onDelta) ?? 'ответ';

      return { text, stop: 'stop' };
    },
  };
}

function collect(): { events: ChatEvent[]; emit: (event: ChatEvent) => void } {
  const events: ChatEvent[] = [];

  return { events, emit: (event) => events.push(event) };
}

const pages = [
  page('src/critic.ts', 'проверка доказательств и утверждений модели'),
  page('src/provider.ts', 'обращение к модели и кэш ответов'),
];

describe('разговор', () => {
  it.each([0, 1])('ограничивает историю ответчика до %i реплик', async (historyTurns) => {
    const llm = stubLlm();
    await runChat({
      question: 'проверка доказательств',
      source: source(pages),
      map: buildCorpusMap(pages),
      llm,
      config: config({ historyTurns }),
      history: [
        { role: 'user', content: 'лишний вопрос' },
        { role: 'assistant', content: 'прошлый ответ' },
        { role: 'user', content: '  ' },
      ],
      emit: () => {},
    });
    expect(llm.roles).toContain('answer');
    expect(llm.sent.join(' ')).not.toContain('лишний вопрос');
    expect(llm.sent.join(' ').includes('прошлый ответ')).toBe(historyTurns === 1);
  });

  it('не принимает оборванную проверку достаточности за подтверждение полноты', async () => {
    const question = 'Как работает проект?';
    const state = createState({ question, ask: question, normalised: false, maxSectionPages: 2 });
    const llm: Llm = {
      complete: async () => {
        throw new IncompleteResponseError('{"enough":true,');
      },
      completeFull: async () => ({ text: '', stop: 'stop' }),
      stream: async () => ({ text: '', stop: 'stop' }),
    };

    await expect(
      checkSufficiency({
        state,
        source: source(pages),
        inventory: '- src/index.ts',
        llm,
        config: config(),
        round: 1,
        emit: () => undefined,
      }),
    ).rejects.toBeInstanceOf(IncompleteResponseError);
  });

  it('идёт потоком: чтобы читатель видел процесс, а не пустой экран', async () => {
    const llm = stubLlm({ answer: (onDelta) => (onDelta('кусок'), 'кусок') });
    const { events, emit } = collect();

    await runChat({
      question: 'как происходит проверка доказательств',
      source: source(pages),
      map: buildCorpusMap(pages),
      llm,
      config: config(),
      emit,
    });

    expect(events.some((event) => event.type === 'stage')).toBe(true);
    expect(events.some((event) => event.type === 'queries')).toBe(true);
    expect(events.some((event) => event.type === 'hits')).toBe(true);
    expect(events.some((event) => event.type === 'delta')).toBe(true);
    expect(events.at(-1)).toMatchObject({ type: 'done' });
  });

  it('показывает, что прочитано: ответ должен быть проверяемым', async () => {
    const { events, emit } = collect();

    await runChat({
      question: 'проверка доказательств',
      source: source(pages),
      map: buildCorpusMap(pages),
      llm: stubLlm(),
      config: config(),
      emit,
    });

    const reading = events.filter((event) => event.type === 'reading');
    expect(reading.length).toBeGreaterThan(0);
  });

  it('разбирает вопрос на запросы до поиска: «как запустить» словами документации', async () => {
    const llm = stubLlm({
      plan: () =>
        JSON.stringify({
          queries: ['скрипты сборки', 'команда запуска'],
          expects: 'howto',
          expectsLong: false,
        }),
    });
    const { events, emit } = collect();

    await runChat({
      question: 'как запустить генерацию',
      source: source([page('package.json', 'скрипты сборки и команда запуска генерации', [])]),
      map: buildCorpusMap([]),
      llm,
      config: config(),
      emit,
    });

    const queries = events.find((event) => event.type === 'queries');
    expect(queries).toMatchObject({ queries: ['скрипты сборки', 'команда запуска'] });
    expect(llm.roles).toContain('plan');
  });

  it('сообщает о нехватке и добирает материал вторым кругом', async () => {
    const llm = stubLlm({
      gate: () =>
        JSON.stringify({
          enough: false,
          missing: [{ what: 'кэш ответов', candidates: ['src/provider.ts'], queries: [] }],
        }),
    });
    const { events, emit } = collect();

    await runChat({
      question: 'проверка доказательств',
      source: source(pages),
      map: buildCorpusMap(pages),
      llm,
      config: config(),
      emit,
    });

    expect(events.some((event) => event.type === 'missing')).toBe(true);
    expect(llm.roles.filter((role) => role === 'gate')).toHaveLength(1);
  });

  it('не зацикливается: проверка, всегда отвечающая «мало», не отменяет ответ', async () => {
    const llm = stubLlm({
      gate: () =>
        JSON.stringify({
          enough: false,
          missing: [{ what: 'новое', candidates: [], queries: ['другие слова'] }],
        }),
    });
    const { events, emit } = collect();

    await runChat({
      question: 'проверка доказательств',
      source: source(pages),
      map: buildCorpusMap(pages),
      llm,
      config: config({ maxRounds: 2 }),
      emit,
    });

    expect(llm.roles.filter((role) => role === 'gate')).toHaveLength(1);
    expect(events.at(-1)).toMatchObject({ type: 'done' });
  });

  it('отвечает одним вызовом, когда материала мало', async () => {
    const llm = stubLlm();

    await runChat({
      question: 'проверка доказательств',
      source: source(pages),
      map: buildCorpusMap(pages),
      llm,
      config: config(),
      emit: () => undefined,
    });

    expect(llm.roles).toContain('answer');
    expect(llm.roles).not.toContain('sections');
  });

  it('оставляет обычный ответ по умолчанию даже при большом объёме материала', async () => {
    const big = Array.from({ length: 8 }, (_, index) =>
      page(`src/big${index}.ts`, 'проверка доказательств '.repeat(600)),
    );
    const llm = stubLlm();

    const { events, emit } = collect();

    await runChat({
      question: 'проверка доказательств',
      source: source(big),
      map: buildCorpusMap(big),
      llm,
      config: config({ contextCharBudget: 20_000 }),
      emit,
    });

    expect(llm.roles).not.toContain('sections');
    expect(llm.roles).toContain('answer');
    const shape = events.find((event) => event.type === 'shape' && event.kind === 'sections');
    expect(shape).toBeUndefined();
  });

  it('дочитывает файл, который раздел назвал прозой вместо блока заявки', async () => {
    /**
     * Раздел часто не ставит блок, а пишет «тело не приведено» и называет путь
     * рядом. Такой путь тоже читается: иначе честная фраза остаётся тупиком,
     * хотя файл лежит в корпусе и открывается одной операцией.
     */
    const big = Array.from({ length: 8 }, (_, index) =>
      page(`src/big${index}.ts`, 'проверка доказательств '.repeat(600)),
    );
    const target = page('test/add.test.ts', 'тесты добавления задач');

    const source: CorpusSource = {
      pages: [target, ...big],
      lines: (path) =>
        path === 'test/add.test.ts'
          ? ['test("add", () => {', '  expect(add(1, 2)).toBe(3);', '});']
          : [],
      slice: () => '',
    };

    let calls = 0;
    const llm = stubLlm({
      section: () => {
        calls += 1;

        return calls === 1
          ? 'Тело `test/add.test.ts` в материалах не приведено.'
          : 'Тест складывает числа и проверяет результат.';
      },
    });

    const { events, emit } = collect();

    await runChat({
      question: 'проверка доказательств',
      source,
      map: buildCorpusMap(source.pages),
      llm,
      config: config({ contextCharBudget: 20_000 }),
      mode: 'reasoning',
      emit,
    });

    expect(llm.sent.join('\n')).toContain('expect(add(1, 2)).toBe(3);');
    expect(events.some((event) => event.type === 'stage' && event.note.includes('Дочитываю'))).toBe(
      true,
    );
    expect(events.at(-1)).toMatchObject({ type: 'done' });
  });

  it('делится дочитанным с соседними разделами и помнит, что уже сказано', async () => {
    /**
     * Факт, найденный одним разделом, не должен снова считаться отсутствующим
     * в соседнем: дочитанный файл закрепляется за всем разбором. А следующий
     * раздел видит суть и единицы предыдущего, иначе повторяет его словами.
     */
    const body = ['test("add", () => {', '  expect(add(1, 2)).toBe(3);', '});'].join('\n');
    const big = Array.from({ length: 8 }, (_, index) =>
      page(`src/big${index}.ts`, 'проверка доказательств '.repeat(600)),
    );
    const target: CorpusPage = {
      ...page('test/add.test.ts', 'тесты добавления задач'),
      get raw(): string {
        return body;
      },
      rawState: 'ok',
    };

    const source: CorpusSource = {
      pages: [target, ...big],
      lines: (path) => (path === 'test/add.test.ts' ? body.split('\n') : []),
      slice: () => '',
    };

    let calls = 0;
    const llm = stubLlm({
      sections: () =>
        JSON.stringify({
          thesis: 'тезис',
          sections: [
            {
              title: 'Проверки',
              question: 'какие тесты проверяют',
              why: 'зачем',
              queries: ['проверка'],
            },
            {
              title: 'Поведение',
              question: 'как ведёт себя задача',
              why: 'зачем',
              queries: ['проверка'],
            },
          ],
        }),
      section: () => {
        calls += 1;

        return calls === 1 ? 'Тело `test/add.test.ts` в материалах не приведено.' : 'ответ раздела';
      },
    });

    await runChat({
      question: 'проверка доказательств',
      source,
      map: buildCorpusMap(source.pages),
      llm,
      config: config({ contextCharBudget: 20_000 }),
      mode: 'reasoning',
      emit: () => undefined,
    });

    const withBody = llm.sent.filter((text) => text.includes('expect(add(1, 2)).toBe(3);'));

    // Первый раз — дочитка первого раздела, второй — материал второго из закреплённого.
    expect(withBody.length).toBeGreaterThanOrEqual(2);
    expect(llm.sent.some((text) => text.includes('Суть: ответ раздела'))).toBe(true);
    expect(
      llm.sent.some((text) => text.includes('Единицы: ') && text.includes('test/add.test.ts')),
    ).toBe(true);
  });

  it('отдаёт модели исходник, а не только пересказ: иначе ответ «команд не приведено»', async () => {
    /**
     * Ровно тот случай, что был в жизни: описание корневого `package.json`
     * говорит «здесь команды запуска», а сами строки есть только в файле.
     * Прежде в контекст шёл лишь текст описания, и ответчик честно отвечал,
     * что значений не предоставлено, — хотя файл был отобран.
     */
    const manifest: CorpusPage = {
      path: 'package.json',
      title: 'package.json',
      summary: 'манифест проекта',
      text: 'Назначение: показывает, какие процессы запускает окружение, но не приводит их.',
      brief: 'манифест проекта',
      get raw(): string {
        return '{"scripts":{"generate:jsdoc":"auto-js-doc-gen generate --dir ."}}';
      },
      nodes: [],
      capabilities: [],
      kind: 'page',
    };

    const llm = stubLlm({
      plan: () =>
        JSON.stringify({
          queries: ['команда запуска генерации'],
          expects: 'howto',
          expectsLong: false,
        }),
    });

    await runChat({
      question: 'как запустить генерацию',
      source: source([manifest]),
      map: buildCorpusMap([manifest]),
      llm,
      config: config(),
      emit: () => undefined,
    });

    const answerContext = llm.sent.at(-1) ?? '';
    expect(answerContext).toContain('auto-js-doc-gen generate --dir .');
    expect(answerContext).toContain('ИСХОДНИК');
  });

  it('добирает тело сущности из семантического попадания', async () => {
    const body = ['run() {', '  this.fn();', '}'].join('\n');
    const engine: CorpusPage = {
      ...page('src/engine.ts', 'движок задач'),
      raw: '',
      rawState: 'missing',
    };
    const engineSource: CorpusSource = {
      pages: [engine],
      lines: () => body.split('\n'),
      slice: () => body,
    };
    const llm = stubLlm();
    const { events, emit } = collect();

    await runChat({
      question: 'что делает run',
      source: engineSource,
      map: buildCorpusMap([engine]),
      llm,
      config: config(),
      emit,
      semantic: async () => [
        {
          path: 'src/engine.ts',
          score: 0.9,
          entity: { name: 'run', relPath: 'src/engine.ts', fromLine: 1, toLine: 3 },
        },
      ],
    });

    expect(llm.sent.at(-1)).toContain('this.fn()');
    expect(events.some((event) => event.type === 'reading' && event.source.state === 'ok')).toBe(
      true,
    );
  });

  it('помечает недоступный исходник сбоем чтения, а не отсутствием кода', async () => {
    const llm = stubLlm();
    const broken: CorpusPage = {
      ...page('src/bench.ts', 'описание Bench'),
      raw: '',
      rawState: 'missing',
    };

    await writeSingle({
      state: createState({
        question: 'что делает Bench.run',
        ask: 'Bench.run',
        normalised: false,
        maxSectionPages: 3,
      }),
      pages: [broken],
      source: source([broken]),
      inventory: '- src/bench.ts',
      history: [],
      llm,
      config: config(),
      emit: () => undefined,
    });

    expect(llm.sent.join('\n')).toContain('ИСХОДНИК НЕДОСТУПЕН');
  });

  it('не теряет пометку у страницы, вытесненной в краткие', async () => {
    const llm = stubLlm();
    const normal = Array.from({ length: 4 }, (_, index) =>
      page(`src/part${index}.ts`, 'описание части'),
    );
    const broken: CorpusPage = {
      ...page('src/bench.ts', 'описание Bench'),
      raw: '',
      rawState: 'missing',
    };

    await writeSingle({
      state: createState({
        question: 'что делает Bench.run',
        ask: 'Bench.run',
        normalised: false,
        maxSectionPages: 3,
      }),
      pages: [...normal, broken],
      source: source([...normal, broken]),
      inventory: '- src/bench.ts',
      history: [],
      llm,
      config: config(),
      emit: () => undefined,
    });

    expect(llm.sent.join('\n')).toContain('ИСХОДНИК НЕДОСТУПЕН');
  });

  it('отдаёт событие ошибки, а не молчит, когда корпус пуст', async () => {
    const { events, emit } = collect();

    await runChat({
      question: 'что угодно',
      source: source([]),
      map: buildCorpusMap([]),
      llm: stubLlm(),
      config: config(),
      emit,
    });

    expect(events.at(-1)).toMatchObject({ type: 'error' });
  });

  it('останавливается по отмене клиента', async () => {
    const llm = stubLlm();
    let alive = true;
    const events: ChatEvent[] = [];

    await runChat({
      question: 'проверка доказательств',
      source: source(pages),
      map: buildCorpusMap(pages),
      llm,
      config: config(),
      emit: (event) => {
        events.push(event);
        if (event.type === 'hits') alive = false;
      },
      isAlive: () => alive,
    });

    expect(events.some((event) => event.type === 'done')).toBe(false);
  });
});

/** План из N разделов: у каждого своё название, чтобы их было видно в материале сводки. */
function planOf(titles: string[]): string {
  return JSON.stringify({
    thesis: 'тезис разбора',
    sections: titles.map((title) => ({
      title,
      question: `что говорит раздел ${title}`,
      why: 'зачем',
      queries: ['проверка'],
    })),
  });
}

function summaryPrompt(llm: { sent: string[] }): string | undefined {
  return llm.sent.find((text) => text.includes('РАЗДЕЛЫ РАЗБОРА (все'));
}

describe('режим «Спроси Вики»: сводка и разделы', () => {
  it('строит разделы всегда, даже когда материала мало', async () => {
    /**
     * Прежде форма зависела от объёма: на небольшом вопросе ответ приходил
     * одним потоком, без разборов и без сводки. Теперь разделы — свойство
     * режима, и читатель получает одинаковую структуру при любом объёме.
     */
    const llm = stubLlm();
    const { events, emit } = collect();

    await runChat({
      question: 'проверка доказательств',
      source: source(pages),
      map: buildCorpusMap(pages),
      llm,
      config: config(),
      mode: 'reasoning',
      emit,
    });

    expect(llm.roles).toEqual(expect.arrayContaining(['sections', 'section', 'summary']));
    expect(events.find((event) => event.type === 'shape')).toMatchObject({
      kind: 'sections',
    });
    expect(events.at(-1)).toMatchObject({ type: 'done' });
  });

  it('отдаёт сводку после всех разделов и до завершения', async () => {
    const llm = stubLlm({ sections: () => planOf(['Установка', 'Запуск']) });
    const { events, emit } = collect();

    await runChat({
      question: 'как запустить проект',
      source: source(pages),
      map: buildCorpusMap(pages),
      llm,
      config: config(),
      mode: 'full',
      emit,
    });

    const done = events.map((event) => event.type);
    const summary = done.lastIndexOf('answer-summary');
    const lastSection = done.lastIndexOf('section-done');

    expect(summary).toBeGreaterThan(-1);
    expect(summary).toBeGreaterThan(lastSection);
    expect(done.at(-1)).toBe('done');
    expect(events.find((event) => event.type === 'answer-summary')).toMatchObject({
      summary: 'сводка',
    });
  });

  it('сохраняет частичный ответ даже при обрыве внутри служебного блока', async () => {
    const llm = stubLlm();
    llm.stream = async (_params, emit) => {
      const text = 'Полученный ответ\n<<НЕ ХВАТАЕТ>>\n';
      emit(text);
      return { text, stop: 'length' };
    };
    const { events, emit } = collect();
    await runChat({
      question: 'как запустить проект',
      source: source(pages),
      map: buildCorpusMap(pages),
      llm,
      config: config(),
      mode: 'chat',
      emit,
    });
    expect(events.find((event) => event.type === 'answer-done')).toMatchObject({
      text: 'Полученный ответ',
    });
    expect(events.some((event) => event.type === 'answer-summary')).toBe(false);
    expect(events.at(-1)).toMatchObject({ type: 'done', partial: true });
  });

  it('помечает оборванный reasoning-раздел и не суммирует его как полный', async () => {
    const base = stubLlm({ sections: () => planOf(['Установка']) });
    const partial = 'Частичный раздел без завершения';
    const llm: Llm = {
      complete: (params) => base.complete(params),
      completeFull: (params) => base.completeFull(params),
      async stream(params, emit) {
        if (params.messages[0]?.content.includes('один раздел ответа')) {
          emit(partial);
          return { text: partial, stop: 'length' };
        }

        return base.stream(params, emit);
      },
    };
    const { events, emit } = collect();

    await runChat({
      question: 'как запустить проект',
      source: source(pages),
      map: buildCorpusMap(pages),
      llm,
      config: config(),
      mode: 'reasoning',
      emit,
    });

    expect(events.find((event) => event.type === 'section-done')).toMatchObject({
      body: partial,
    });
    expect(events.some((event) => event.type === 'answer-summary')).toBe(false);
    expect(events.at(-1)).toMatchObject({
      type: 'done',
      truncated: [],
      partial: true,
    });
    expect(events.at(-1)).toMatchObject({
      verification: {
        details: { limits: expect.arrayContaining([expect.stringContaining('лимите токенов')]) },
      },
    });
    expect(events).not.toContainEqual({
      type: 'delta',
      text: `\n\n${INCOMPLETE_RESPONSE_WARNING}`,
      section: 0,
    });
  });

  it('строит сводку по всем разделам, а не по первому', async () => {
    const llm = stubLlm({ sections: () => planOf(['Установка', 'Запуск']) });

    await runChat({
      question: 'как запустить проект',
      source: source(pages),
      map: buildCorpusMap(pages),
      llm,
      config: config(),
      mode: 'full',
      emit: () => undefined,
    });

    const prompt = summaryPrompt(llm);

    expect(prompt).toContain('как запустить проект');
    expect(prompt).toContain('все, 2');
    expect(prompt).toContain('## Установка');
    expect(prompt).toContain('## Запуск');
  });

  it('пишет раздел даже когда план не разобрался', async () => {
    /**
     * Разделы в этом режиме обещаны всегда, поэтому сломанный план не повод
     * остаться без ответа: один раздел по самому вопросу лучше ошибки на весь
     * ответ. Сводка в этом случае тоже строится — по этому же разделу.
     */
    const llm = stubLlm({ sections: () => 'не json' });
    const { events, emit } = collect();

    await runChat({
      question: 'проверка доказательств',
      source: source(pages),
      map: buildCorpusMap(pages),
      llm,
      config: config(),
      mode: 'full',
      emit,
    });

    expect(events.filter((event) => event.type === 'section-done')).toHaveLength(1);
    expect(events.some((event) => event.type === 'answer-summary')).toBe(true);
    expect(events.some((event) => event.type === 'error')).toBe(false);
  });

  it('не теряет ни одного раздела на большом вопросе', async () => {
    /**
     * Девять разделов — предел плана, и все они обязаны дойти до читателя.
     * Ограничение количества здесь было бы потерей темы, а не экономией:
     * вопрос просил разбор целиком.
     */
    const titles = Array.from({ length: 9 }, (_, index) => `Тема ${index + 1}`);
    const llm = stubLlm({ sections: () => planOf(titles) });
    const { events, emit } = collect();

    await runChat({
      question: `Разбери устройство проекта целиком: ${'проверка доказательств '.repeat(120)}`,
      source: source(pages),
      map: buildCorpusMap(pages),
      llm,
      config: config(),
      mode: 'full',
      emit,
    });

    const finished = events.filter((event) => event.type === 'section-done');

    expect(finished).toHaveLength(9);
    expect(finished.map((event) => (event.type === 'section-done' ? event.index : -1))).toEqual([
      0, 1, 2, 3, 4, 5, 6, 7, 8,
    ]);
    expect(events.some((event) => event.type === 'error')).toBe(false);

    const prompt = summaryPrompt(llm);
    expect(prompt).toContain('все, 9');
    for (const title of titles) expect(prompt).toContain(`## ${title}`);
  });

  it('короткий режим по-прежнему отвечает одним вызовом', async () => {
    const llm = stubLlm();

    await runChat({
      question: 'проверка доказательств',
      source: source(pages),
      map: buildCorpusMap(pages),
      llm,
      config: config(),
      mode: 'short',
      emit: () => undefined,
    });

    expect(llm.roles).toContain('answer');
    expect(llm.roles).not.toContain('sections');
  });
});
