import { describe, expect, it, vi } from 'vitest';
import { Citations } from '../chat/citations';
import type { ChatEvent } from '../chat/events';
import { runChat } from '../chat/session';
import { GAP_CLOSE, GAP_OPEN } from '../chat/stages/repair';
import { createAnswerTranscript } from '../chat/transcript';
import { loadRagConfig } from '../config';
import type { CorpusPage } from '../corpus/types';
import type { Llm } from '../llm';
import { buildCorpusMap } from '../retrieve/map';
import type { WorldHit } from '../world/search';
import { answer } from '../world/stream';

const path = 'src/price.ts';
const config = loadRagConfig({ models: { answer: 'test', router: 'test', heavy: 'test' } });

async function chat(
  draft: string,
  options: {
    raw?: string;
    repair?: string;
    summary?: string;
    reasoning?: boolean;
    cut?: boolean;
    inspect?: number;
    contextCharBudget?: number;
  } = {},
) {
  const raw = options.raw ?? 'export function price(a: number) {\n  return a * 2;\n}\n';
  const lines = raw.split('\n');
  const page: CorpusPage = {
    kind: 'page',
    path,
    title: 'Цена',
    text: 'Расчёт цены',
    summary: 'Цена',
    brief: 'Цена',
    raw,
    rawState: 'ok',
    nodes: [],
    capabilities: [],
  };
  const events: ChatEvent[] = [];
  const observed: string[] = [];
  const llm: Llm = {
    completeFull: vi.fn(),
    complete: async ({ messages }) => {
      const system = messages[0]!.content;
      if (messages.at(-1)!.content.includes('ЧЕРНОВИК ОТВЕТА')) return options.repair!;
      if (system.includes('поисковые запросы'))
        return JSON.stringify({ queries: ['цена'], expects: 'fact', expectsLong: false });
      if (system.includes('методолог'))
        return JSON.stringify({
          thesis: 'Цена',
          sections: [{ title: 'Расчёт', question: 'Что?', queries: ['цена'] }],
        });
      return options.summary ?? 'Сводка';
    },
    stream: async ({ messages }, delta) => {
      observed.push(messages.at(-1)!.content);
      delta(draft);
      return { text: draft, stop: options.cut ? 'length' : 'stop' };
    },
  };
  const inspect = options.inspect;
  await runChat({
    question: 'Как формируется цена?',
    config: {
      ...config,
      maxUnitChars: 1200,
      contextCharBudget: options.contextCharBudget ?? config.contextCharBudget,
    },
    source: {
      pages: [page],
      lines: () => lines,
      slice: () => raw,
      ...(inspect && {
        research: {
          findings: [],
          fileDescriptions: [],
          excerpts: [{ path, fromLine: inspect, toLine: inspect, text: lines[inspect - 1]! }],
        },
      }),
    },
    map: buildCorpusMap([page]),
    llm,
    prepared: { paths: [path], rounds: 1, calls: 0, chars: 0 },
    emit: (event) => events.push(event),
    mode: options.reasoning ? 'reasoning' : 'chat',
  });
  const transcript = createAnswerTranscript();
  events.forEach((event) => transcript.accept(event));
  return { events, observed, text: transcript.text() };
}

describe('Сверка ссылок Вики по фактически показанному материалу', () => {
  it('подставляет путь по ID и сохраняет проверяемые ссылки, примеры и адреса', async () => {
    const good = [
      'Код [E1]. См. `src/price.ts:1–3` или [файл](./src/price.ts#L2-L3).',
      'Для Node.js запусти 127.0.0.1:3031 и открой https://host/api.ts:111',
      '```ts\nconst example = "new.ts:999";\n```',
    ].join('\n\n');
    const result = await chat(good);
    expect(result.observed[0]).toContain('[E1]');
    expect(result.events).toContainEqual({
      type: 'answer-done',
      text: good.replace('[E1]', '`src/price.ts`'),
    });
    expect(result.events.at(-1)).not.toHaveProperty('partial');
  });

  it.each([
    '[E999]',
    '[E13, строки 55–57]',
    '[E6, строки 346–347, 412–457]',
    '[E1, строки 1–2, 3–77]',
    '[E1, строки 1–2, неизвестно]',
    '[E1, строки 2–1]',
    '[E1, строки 0]',
    '`src/noSuch.ts`',
    '`src/price.ts:0`',
    'src/price.ts:2–99',
    '[файл](src/price.ts#L99)',
    '`src/price.ts`, строка 90',
    'src/price.ts:2-1',
    '`src/price.ts`:888',
    'src/price.ts:4',
  ])('оставляет тезис с ошибочной ссылкой %s и сообщает об этом в отчёте', async (link) => {
    const result = await chat('Надёжное [E1].\n\nОшибка здесь ' + link);
    expect(result.events.at(-1)).toMatchObject({ type: 'done', partial: true });
    expect(result.events.some((event) => event.type === 'delta')).toBe(true);
    expect(result.events.some((event) => event.type === 'answer-summary')).toBe(false);
    expect(result.text).toContain('Надёжное');
    expect(result.text).toBe('Надёжное `src/price.ts`.\n\nОшибка здесь ' + link);
    expect(result.events.at(-1)).toMatchObject({
      verification: { details: { citations: [expect.any(String)] }, confirmed: [] },
    });
  });

  it('раскрывает ссылку с перечислением строк только при подтверждении каждого фрагмента', () => {
    const ledger = new Citations();
    for (let index = 1; index < 6; index++) ledger.label('other-' + index);
    ledger.label(path);
    const raw = '346: x\n347: y\n412: z\n413: t';
    ledger.local([{ path, raw, rendered: raw, numbered: true }], raw);
    expect(ledger.check('См. [E6, строки 346–347, 412–413].')).toEqual({
      text: 'См. `src/price.ts:346–347`, `src/price.ts:412–413`.',
      rejected: false,
    });
    expect(ledger.check('[E6, строки 346–347, 412–457]').rejected).toBe(true);
    expect(ledger.check('[E6, строки 346–413]').rejected).toBe(true);
  });

  it('не доверяет всему диапазону при адресной выдаче, принимает только реальные inspect и repair', async () => {
    const raw = Array.from({ length: 500 }, (_, i) => '// код ' + (i + 1)).join('\n');
    const claim = 'Код `src/price.ts:251`';
    const missed = await chat(claim, { raw });
    expect(missed.observed[0]).not.toContain('код 251');
    expect(missed.text).toBe(claim);
    expect(missed.events.at(-1)).toMatchObject({
      partial: true,
      verification: {
        details: { read: [{ path, fromLine: 251, toLine: 251 }] },
        continuation: expect.stringContaining(path + ':251'),
      },
    });
    const found = await chat(claim, { raw, inspect: 251 });
    expect(found.observed[0]).toContain('251: // код 251');
    expect(found.text).toContain(claim);
    const draft = 'Ошибка здесь `bad.ts:77`\n' + GAP_OPEN + '\nsrc/price.ts:251-252\n' + GAP_CLOSE;
    const fixed = await chat(draft, { raw, repair: claim });
    expect(fixed.text).toBe(claim);
    const invalid = await chat(draft, { raw, repair: 'Смотри src/price.ts:251–253' });
    expect(invalid.text).toBe('Смотри src/price.ts:251–253');
    expect(invalid.events.at(-1)).toMatchObject({ partial: true });
  });

  it('сохраняет блок кода рядом с ошибочной меткой', async () => {
    const code = '```js\nconst line = "example.ts:77";\n```';
    const result = await chat('Ложь [E8]\n' + code + '\nЗдесь `[E1]`');
    expect(result.text).toContain(code);
    expect(result.text).toContain('Здесь `src/price.ts`');
    expect(result.text).toContain('Ложь [E8]');
  });

  it.each([false, true])(
    'отмечает заявку, не поместившуюся в окно при переписывании, reasoning=%s',
    async (reasoning) => {
      const raw = Array.from({ length: 500 }, (_, i) => '// текст строки исходника ' + i).join(
        '\n',
      );
      const draft = ['Черновик', GAP_OPEN, 'src/price.ts:1-500', GAP_CLOSE].join('\n');
      const result = await chat(draft, {
        raw,
        reasoning,
        contextCharBudget: 8000,
        repair: 'Переписанный ответ.',
      });
      expect(result.text).toContain('Переписанный ответ');
      expect(result.text).not.toContain('Не удалось дочитать');
      expect(result.events.at(-1)).toMatchObject({
        verification: {
          details: {
            limits: expect.arrayContaining([expect.stringContaining('окно')]),
            read: expect.arrayContaining([expect.objectContaining({ path })]),
          },
        },
      });
      expect(result.events.at(-1)).toMatchObject({ type: 'done', partial: true });
    },
  );

  it('не теряет признак обрыва и число страниц при неподтверждённой ссылке', async () => {
    const result = await chat('Неверно [E99]', { cut: true });
    expect(result.text).toBe('Неверно [E99]');
    expect(result.events.at(-1)).toMatchObject({
      verification: {
        details: {
          limits: [expect.stringContaining('лимите токенов')],
          citations: [expect.stringContaining('[E99]')],
        },
      },
    });
    expect(result.events.at(-1)).toMatchObject({
      partial: true,
      sources: [path],
      usage: { pages: 1 },
    });
  });

  it('не даёт приписать новые выдуманные источники в сводке', async () => {
    const result = await chat('Описание [E1].\n\nДетали.', {
      summary: 'Нашёл баг в src/no.ts:99.',
    });
    expect(result.text).toContain('Описание');
    expect(result.text).not.toContain('Нашёл баг');
    expect(result.events.at(-1)).toMatchObject({ type: 'done', partial: true });
  });

  it('проверяет разделы и итоговую историю рассуждений', async () => {
    const result = await chat('Подтверждено [E1].\n\nОшибка в `src/price.ts:400`.', {
      reasoning: true,
    });
    expect(result.text).toContain('Ошибка в `src/price.ts:400`');
    expect(result.text.match(/Подтверждено/g)).toHaveLength(1);
    expect(result.events.find((event) => event.type === 'section-done')).toMatchObject({
      body: 'Подтверждено `src/price.ts`.\n\nОшибка в `src/price.ts:400`.',
    });
    expect(result.events.at(-1)).toMatchObject({
      verification: { details: { citations: [expect.stringContaining('src/price.ts:400')] } },
    });
    expect(result.events.at(-1)).toMatchObject({ type: 'done', partial: true });
  });

  it('различает одинаковые пути разных галактик и не выдумывает номер при его отсутствии', async () => {
    const base: WorldHit = {
      generation: 'g',
      projectId: '1',
      path,
      title: 'Цена',
      text: 'Расчёт',
      kind: 'page',
      localScore: 1,
      score: 1,
      galaxyName: 'cars',
      fromLine: 4,
    };
    const hits: WorldHit[] = [
      base,
      {
        ...base,
        galaxyName: 'bikes',
        fromLine: undefined,
        sourceOffset: 0,
        text: '2: a+b\n…\n15: TOTAL',
      },
    ];
    const events: ChatEvent[] = [];
    const text = [
      'Верные [E1], [E2], [bikes:src/price.ts:15].',
      'Границы [E2, строки 2, 15].',
      'Ошибка [E2, строки 2, 4].',
      'Ошибка [E1, строки 15].',
      'Ошибка [cars:src/price.ts:15].',
      'Ошибка [bikes:src/price.ts:4].',
      'Ошибка [boats:src/price.ts].',
      'Ошибка [bikes:src/price.ts:2–15].',
      'Ошибка [src/price.ts:4].',
    ].join('\n\n');
    await answer(
      { question: 'Где ошибка?', mode: 'chat' },
      { hits, partial: false, failures: [] },
      { models: { answer: 'test' }, provider: { complete: async () => ({ text }) } },
      config,
      new AbortController().signal,
      (event) => events.push(event),
    );
    expect(events.at(-1)).toMatchObject({
      type: 'done',
      partial: true,
      usage: { calls: 1, pages: 2 },
      sources: ['cars:src/price.ts:4', 'bikes:src/price.ts'],
    });
    const final = events.find((e) => e.type === 'answer-done');
    expect(final?.text).toContain(
      'Верные [cars:src/price.ts:4], [bikes:src/price.ts], [bikes:src/price.ts:15].',
    );
    expect(final?.text).toContain('Ошибка [E2, строки 2, 4].');
    expect(events.at(-1)).toMatchObject({
      verification: {
        details: {
          read: expect.arrayContaining([{ path: 'bikes:src/price.ts', fromLine: 4, toLine: 4 }]),
        },
      },
    });
    expect(final?.text).toContain('Границы [bikes:src/price.ts:2], [bikes:src/price.ts:15].');
  });

  it.each([0, 1])('в чате мира оставляет до %i реплик истории', async (historyTurns) => {
    const sent: string[] = [];
    const hit: WorldHit = {
      generation: 'g',
      projectId: '1',
      path,
      title: 'Цена',
      text: 'Расчёт',
      kind: 'page',
      localScore: 1,
      score: 1,
      galaxyName: 'cars',
    };
    await answer(
      {
        question: 'Цена?',
        mode: 'chat',
        history: [
          { role: 'user', content: 'лишний вопрос' },
          { role: 'assistant', content: 'прошлый ответ' },
        ],
      },
      { hits: [hit], partial: false, failures: [] },
      {
        models: { answer: 'test' },
        provider: {
          complete: async ({ messages }) => {
            sent.push(...messages.map(({ content }) => content));
            return { text: 'Ответ' };
          },
        },
      },
      { ...config, historyTurns },
      new AbortController().signal,
      () => {},
    );
    expect(sent).toContainEqual(expect.stringContaining('Цена?'));
    expect(sent).not.toContain('лишний вопрос');
    expect(sent.includes('прошлый ответ')).toBe(historyTurns === 1);
  });

  it('не скрывает обрыв потока мира и считает уникальные ссылки даже при ложном адресе', async () => {
    const hit: WorldHit = {
      generation: 'g',
      projectId: '1',
      path,
      title: 'Цена',
      text: 'Расчёт',
      kind: 'page',
      localScore: 1,
      score: 1,
      galaxyName: 'cars',
      fromLine: 4,
    };
    const events: ChatEvent[] = [];
    await answer(
      { question: 'Цена', mode: 'chat' },
      { hits: [hit, hit], partial: false, failures: [] },
      {
        models: { answer: 'test' },
        provider: {
          complete: async () => ({ text: 'Неверно [cars:src/price.ts:501]', stop: 'length' }),
        },
      },
      config,
      new AbortController().signal,
      (event) => events.push(event),
    );
    expect(events.at(-1)).toMatchObject({
      partial: true,
      usage: { pages: 1, calls: 1 },
      sources: ['cars:src/price.ts:4'],
    });
    const final = events.find((e) => e.type === 'answer-done');
    expect(final?.text).toBe('Неверно [cars:src/price.ts:501]');
    expect(events.at(-1)).toMatchObject({
      verification: {
        details: {
          limits: [expect.stringContaining('лимите токенов')],
          citations: [expect.stringContaining('cars:src/price.ts:501')],
        },
      },
    });
  });

  it('не учитывает номер из описания, который выглядит как пронумерованный исходник', () => {
    const ledger = new Citations(true);
    ledger.member('a:index.ts', 'a:index.ts', '101: описание');
    expect(ledger.check('[a:index.ts:101]').rejected).toBe(true);
  });
});
