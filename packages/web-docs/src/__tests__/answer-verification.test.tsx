import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { streamChatAnswer } from '../ask/answerStream';
import { historyOf } from '../ask/lifecycle';
import { continuationPrompt, researchPrompt } from '../ask/questions';
import { readChat, sharedChat, type ChatSession } from '../ask/sessionStorage';
import type { ChatTurn } from '../ask/turn';
import type { AnswerVerification } from '../ask/verification';
import { Bubble } from '../components/AskParts';

vi.mock('../docs/doc', () => ({
  findPage: vi.fn(),
  useDocumentation: vi.fn(),
  loadDocumentation: vi.fn(),
  sourceUrl: (path: string, line: number) => 'vscode://file/repo/' + path + ':' + line,
}));

const fact = {
  claim: 'Функция делит стоимость на коэффициент.',
  path: 'src/discount.ts',
  fromLine: 10,
  toLine: 11,
  quote: 'if (factor < 1)\n  return cost / factor;',
  reason: 'Использован оператор деления.',
};
const report: AnswerVerification = {
  status: 'insufficient',
  reason: 'no_new_material',
  explanation: 'Повторный поиск не дал новых материалов.',
  confirmed: [fact],
  refuted: [{ ...fact, claim: 'Стоимость умножается на коэффициент.' }],
  unresolved: ['Проверить контракт <em>скидки</em> и [тест](https://example.org).'],
};
const extra = { path: 'src/consumer.ts', fromLine: 8, toLine: 8, quote: 'return price(10);' };
const details = {
  checked: 3,
  questions: ['Как устроена проверка?', 'Какие фрагменты видит Критик?'],
  claims: ['Не удалось установить контракт.'],
  limits: ['Завершились попытки чтения.'],
  citations: ['Неверная ссылка на диапазон строк.'],
  followUps: ['Дополнительно прочитан потребитель.'],
};
const detailedReport: AnswerVerification = {
  ...report,
  confirmed: [],
  refuted: [],
  unresolved: Array.from({ length: 13 }, (_, i) => 'Запись ' + i),
  basis: [
    { ...fact, kind: 'answer' },
    { ...extra, kind: 'review', observation: 'Вызов <em>price</em>.' },
  ],
  details,
};
const chat: ChatSession = {
  id: 'discount',
  mode: 'ask',
  draft: '',
  pinned: false,
  createdAt: 1,
  updatedAt: 2,
  messages: [],
  title: 'Расчёт скидки',
};

function render(message: ChatTurn) {
  return renderToStaticMarkup(
    <MemoryRouter>
      <Bubble message={message} processOpen={false} onToggleProcess={vi.fn()} />
    </MemoryRouter>,
  );
}

afterEach(() => vi.unstubAllGlobals());

async function stream(events: unknown[], world = false, initial?: AnswerVerification) {
  const data = events.map((event) => 'data: ' + JSON.stringify(event) + '\n\n').join('');
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(data)));
  let turn: ChatTurn = { role: 'assistant', content: '', verification: initial };
  await streamChatAnswer({
    question: 'Что делает функция?',
    history: [],
    mode: 'chat',
    ...(world && { scope: 'all' }),
    signal: new AbortController().signal,
    onRun: vi.fn(),
    update: (change) => {
      turn = change(turn);
    },
  });
  return turn;
}

const done = {
  type: 'done',
  sources: [],
  truncated: [],
  usage: { calls: 1, chars: 100, pages: 1, rounds: 2 },
  verification: report,
};

it('показывает отчёт с проверяемыми цитатами после ответа и сохраняет его отдельно от истории промпта', async () => {
  const text = '> Достаточность источников не подтверждена. ' + report.explanation + '\n\nОтвет.';
  const turn = await stream([{ type: 'answer-done', text }, done]);
  const restored = readChat(JSON.parse(JSON.stringify(sharedChat({ ...chat, messages: [turn] }))));
  expect(restored.messages[0]?.verification).toEqual(report);
  const html = render(restored.messages[0]!);
  expect(html.indexOf('Ответ.')).toBeLessThan(html.indexOf('Проверка ответа'));
  expect(html.split(report.explanation)).toHaveLength(2);
  expect(html).toContain('Подтверждено');
  expect(html).toContain('Опровергнуто');
  expect(html).toContain('Осталось проверить');
  expect(html).toContain(report.refuted[0]!.claim);
  expect(html).toContain(fact.reason);
  expect(html).toContain('src/discount.ts:10–11');
  expect(html).toContain('href="vscode://file/repo/src/discount.ts:10"');
  expect(html).toContain('<pre><code>if (factor &lt; 1)');
  expect(html).toContain('&lt;em&gt;скидки&lt;/em&gt;');
  expect(html).not.toContain('href="https://example.org');
  expect(restored.messages[0]?.content).toBe(text);
  expect(historyOf(restored.messages)).toEqual([{ role: 'assistant', content: fact.claim }]);
});

it('не теряет причину из скрытой сводки раздела и явно показывает пустые категории', async () => {
  const verification = { ...report, confirmed: [], refuted: [], unresolved: [] };
  const turn = await stream([
    {
      type: 'section-done',
      index: 0,
      title: 'Скидки',
      summary: report.explanation,
      body: 'Раздел готов.',
    },
    { ...done, verification },
  ]);
  const html = render(turn);
  expect(html).toContain('Раздел готов.');
  expect(html).toContain(report.explanation);
  expect(html).toContain('Нет подтверждённых утверждений.');
  expect(html).toContain('Нет опровергнутых утверждений.');
  expect(html).toContain('Нет открытых вопросов');
});

it('отделяет переданные строки, замечания Критика, открытые вопросы и ограничения', async () => {
  const turn = await stream([
    { type: 'answer-done', text: 'Итог.' },
    { ...done, verification: detailedReport },
  ]);
  const saved = readChat(JSON.parse(JSON.stringify(sharedChat({ ...chat, messages: [turn] }))));
  expect(saved.messages[0]?.verification).toEqual(detailedReport);
  const html = render(saved.messages[0]!);
  expect(html).toContain('На чём основан ответ');
  expect(html).toContain('При подготовке ответа');
  expect(html).toContain('При уточнении ответа');
  expect(html).toContain('Вызов &lt;em&gt;price&lt;/em&gt;.');
  expect(html.indexOf('Вызов &lt;em&gt;price')).toBeLessThan(html.indexOf(extra.quote));
  expect(html).toContain('href="vscode://file/repo/src/consumer.ts:8"');
  expect(html).toContain('href="vscode://file/repo/src/discount.ts:10"');
  expect(html).toContain('Тезисов с оценкой Критика · 3');
  expect(html).toContain('Для вердикта не хватило');
  expect(html).toContain('Вопросы после исследования · 2');
  for (const value of [
    ...details.questions,
    ...details.claims,
    ...details.limits,
    ...details.citations,
    ...details.followUps,
  ])
    expect(html.split(value)).toHaveLength(2);
  expect(html).not.toMatch(
    /Осталось проверить · 13|Запись 12|Нет подтверждённых|Нет опровергнутых/,
  );
  expect(historyOf(saved.messages)).toEqual([]);
  expect(saved.messages[0]?.content).toBe('Итог.');
});

it('показывает отчёт последним и сохраняет задание на дочитывание для продолжения из истории', async () => {
  const continuation = 'Дочитай суммы в src/discount.ts и сравни их с контрактом.';
  const read = [{ path: 'src/discount.ts', fromLine: 3, toLine: 19 }, { path: 'src/contract.ts' }];
  const verification = { ...detailedReport, details: { ...details, read }, continuation };
  const turn = await stream([
    { type: 'run', runId: 'original', controlToken: 'secret' },
    { type: 'answer-done', text: 'Текст без замечаний.' },
    { ...done, sources: ['src/discount.ts'], verification },
  ]);
  const saved = readChat(JSON.parse(JSON.stringify(sharedChat({ ...chat, messages: [turn] }))));
  const restored = saved.messages[0]!;
  expect(restored.run).toBeUndefined();
  expect(restored.verification).toEqual(verification);
  expect(continuationPrompt(restored)).toBe(continuation);
  const html = renderToStaticMarkup(
    <Bubble message={restored} processOpen={false} onToggleProcess={vi.fn()} onRefine={vi.fn()} />,
  );
  expect(html.indexOf('Текст без замечаний.')).toBeLessThan(html.indexOf('ask__sources'));
  expect(html.indexOf('ask__sources')).toBeLessThan(html.indexOf('Продолжить исследование'));
  expect(html.indexOf('Продолжить исследование')).toBeLessThan(html.indexOf('Проверка ответа'));
  expect(html).toContain('<details class="verification"><summary>');
  expect(html).toContain('Предложено дочитать · 2');
  expect(html).toContain('src/discount.ts:3–19');
  expect(html).toContain('src/contract.ts');
  expect(html).not.toMatch(/Оставшиеся вопросы|Ответ помог|Нужно улучшить|secret|Дочитай суммы/);
});

it('для старого отчёта продолжает открытые вопросы и полные видимые цитаты без журнала', () => {
  const turn: ChatTurn = {
    role: 'assistant',
    content: 'Функция округляет результат.',
    verification: {
      ...detailedReport,
      details: {
        ...details,
        claims: [
          '«Функция округляет результат.» — Нет доказательств.',
          '«Скрытая гипотеза.» — Нет доказательств.',
          'Тезис «Сокращённая фраза…» — Нет данных.',
        ],
      },
    },
  };
  const prompt = continuationPrompt(turn, 'Как работает расчёт?');
  expect(prompt).toContain('Как работает расчёт?');
  expect(prompt).toContain(details.questions[0]);
  expect(prompt).toContain('Подтверждается ли по коду «Функция округляет результат.»?');
  expect(prompt).not.toMatch(
    /гипотеза|Сокращённая|Нет доказательств|Запись|Неверная ссылка|Завершились/,
  );
});

it('при повреждённых адресах сохраняет остальную проверку, не передаёт посторонние поля', () => {
  const restore = (read: unknown) =>
    readChat({
      ...chat,
      messages: [
        {
          role: 'assistant',
          content: 'Ответ',
          verification: { ...detailedReport, details: { ...details, read } },
        },
      ],
    }).messages[0]!.verification!;
  for (const bad of [
    [null],
    [{ path: 'a.ts', fromLine: 1, toLine: 201 }],
    new Array(7).fill({ path: 'b.ts' }),
  ]) {
    const restored = restore(bad);
    expect(restored.details?.read).toBeUndefined();
    expect(restored.details?.checked).toEqual(details.checked);
  }
  expect(restore([{ path: 'a.ts', token: 'secret' }]).details?.read).toEqual([{ path: 'a.ts' }]);
});

it('после загрузки истории разрешает продолжить выбранные вопросы только по действию пользователя', () => {
  const turn: ChatTurn = { role: 'assistant', content: 'Итог.', verification: detailedReport };
  const onRefine = vi.fn();
  const html = renderToStaticMarkup(
    <Bubble message={turn} processOpen={false} onToggleProcess={vi.fn()} onRefine={onRefine} />,
  );
  expect(html.match(/type="checkbox"/g)).toHaveLength(2);
  expect(html).toContain('Дополнение к выбранным вопросам');
  expect(html).toMatch(/type="submit" disabled="">Исследовать выбранные вопросы/);
  expect(onRefine).not.toHaveBeenCalled();
  expect(researchPrompt([details.questions[1]!], '  По исходникам.  ')).toBe(
    'Исследуй следующие вопросы:\n- Какие фрагменты видит Критик?\n\nПо исходникам.',
  );
});

it('показывает вопрос с подтверждённым тезисом отдельно от вопросов для продолжения', async () => {
  const covered = [{ question: 'Как рассчитывается <b>скидка</b>?', claim: fact.claim }];
  const verification = { ...report, details: { ...details, covered } };
  const turn = await stream([
    { type: 'answer-done', text: 'Итог.' },
    { ...done, verification },
  ]);
  const restored = readChat(JSON.parse(JSON.stringify(sharedChat({ ...chat, messages: [turn] }))));
  expect(restored.messages[0]?.verification).toEqual(verification);
  const html = render(restored.messages[0]!);
  expect(html).toContain('<details><summary>Вопросы с подтверждённым тезисом · 1</summary>');
  expect(html).toContain(
    '<strong>Как рассчитывается &lt;b&gt;скидка&lt;/b&gt;?</strong><div>' + fact.claim + '</div>',
  );
  expect(html).toContain('Вопросы без подтверждённого ответа · 2');
  expect(html).not.toContain('Вопросы после исследования');
});

it('показывает отсутствие оценок и отделяет его от нехватки доказательств', () => {
  const verification = { ...detailedReport, details: { ...details, checked: 0, claims: [] } };
  const html = render({ role: 'assistant', content: 'Итог.', verification });
  expect(html).toContain('Нет оценок Критика');
  expect(html).not.toContain('Для вердикта не хватило');
});

it('показывает все цитаты вердикта в соответствующих галактиках', async () => {
  const verification = {
    ...detailedReport,
    basis: [{ ...extra, path: 'back:' + extra.path, kind: 'review' }],
    confirmed: [
      {
        ...fact,
        path: 'front:' + fact.path,
        additional: [{ ...extra, path: 'back:' + extra.path }],
      },
    ],
  };
  const turn = await stream(
    [
      { type: 'world', failures: [], partial: false, hits: [] },
      { type: 'answer-done', text: 'Итог.' },
      { ...done, verification },
    ],
    true,
  );
  const html = render(turn);
  expect(html).toContain('Свидетельства · 2');
  expect(html).toContain('/galaxy/front?file=src%2Fdiscount.ts&amp;line=10');
  expect(html.split('/galaxy/back?file=src%2Fconsumer.ts&amp;line=8')).toHaveLength(3);
  expect(html).not.toContain('vscode://');
});

it('во вселенной ведёт к строке нужной галактики и не открывает одноимённый местный файл', async () => {
  const verification = { ...report, confirmed: [{ ...fact, path: 'shop:' + fact.path }] };
  const turn = await stream(
    [
      { type: 'world', failures: [], partial: false, hits: [] },
      { type: 'answer-done', text: 'Текст ответа' },
      { ...done, verification },
    ],
    true,
  );
  const html = render(turn);
  expect(html).toContain('href="/galaxy/shop?file=src%2Fdiscount.ts&amp;line=10"');
  expect(html).not.toContain('vscode://');
});

it('при перечитывании отбрасывает старую проверку даже при обрыве потока', async () => {
  const turn = await stream([{ type: 'answer-reset' }], false, report);
  expect(turn.verification).toBeUndefined();
  expect(render(turn)).not.toContain('Проверка ответа');
});

it.each([
  { ...report, confirmed: [{ ...fact, additional: [{ ...extra, fromLine: 9 }] }] },
  { ...report, basis: [{ ...extra, kind: 'model' }] },
  { ...report, basis: [{ ...extra, kind: 'answer', observation: 123 }] },
  { ...report, basis: [null] },
  { ...report, details: { ...details, checked: -1 } },
  { ...report, details: { ...details, covered: [{ question: '', claim: fact.claim }] } },
  { ...report, details: { ...details, covered: [null] } },
  { ...report, details: { ...details, claims: [''] } },
  { ...report, details: null },
  { ...report, confirmed: [{ ...fact, fromLine: 12 }] },
  { ...report, refuted: [{ ...fact, quote: ' ' }] },
  { ...report, unresolved: [{}] },
  { ...report, status: 'maybe' },
  undefined,
])('сохраняет ответ с отсутствующим или повреждённым отчётом', async (verification) => {
  const turn = await stream([
    { type: 'answer-done', text: 'Текст' },
    { ...done, verification },
  ]);
  expect(turn.verification).toBeUndefined();
  const restored = readChat({ ...chat, messages: [{ ...turn, verification }] });
  expect(restored.messages[0]?.verification).toBeUndefined();
  const html = render(restored.messages[0]!);
  expect(html).toContain('Текст');
  expect(html).not.toContain('Проверка ответа');
});
