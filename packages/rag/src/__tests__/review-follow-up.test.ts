import { describe, expect, it, vi } from 'vitest';
import { Citations } from '../chat/citations';
import { reviewDiagnosis } from '../chat/diagnosis';
import type { ChatEvent } from '../chat/events';
import { runChat } from '../chat/session';
import { loadRagConfig } from '../config';
import type { CorpusPage, CorpusSource } from '../corpus/types';
import type { CompleteParams, Llm } from '../llm';
import { buildCorpusMap } from '../retrieve/map';

const config = loadRagConfig({
  models: { router: 'r', answer: 'a', heavy: 'c' },
  contextTokens: 32768,
});
const question = 'Почему в блоке «Проверка ответа» пусто?';
const vm = 'src/AskParts.tsx';
const ui = 'src/AnswerVerification.tsx';
const call = 'return <AnswerVerification rows={items}/>';
const code = 'export function renderReport(items) {\n  ' + call + '\n}';
const label = 'if (!rows.length) return "Нет подтверждённых утверждений.";';
const view = 'export function AnswerVerification({rows}) {\n  ' + label + '\n}';
const claim = 'Компонент выводит список результатов.';
const suggestion = 'Для желаемого объяснения стоит разделить наблюдения и выводы.';
const unclear = 'Не удалось установить условие показа подписи.';
const correction =
  'При пустом списке `' +
  vm +
  ':2` передаёт его компоненту, который показывает подпись `' +
  ui +
  ':2`.';
const vote = (id: number, source: string, quote: string) => ({
  id,
  status: 'supported',
  source,
  quote,
  reason: 'Показан код компонента.',
});
const need = {
  id: 2,
  status: 'insufficient_evidence',
  reason: 'Нужно открыть компонент.',
  read: [{ path: ui }],
};
const gaps = ['Почему списки пусты?'];
const assessment = {
  status: 'insufficient' as const,
  reason: 'no_new_material' as const,
  gaps,
  questions: gaps,
};
function setup() {
  const citations = new Citations();
  citations.verification.assessment = assessment;
  citations.local([{ path: vm, raw: code, rendered: code }], code);
  const page: CorpusPage = {
    path: vm,
    raw: code,
    rawState: 'ok',
    title: 'UI',
    text: 'Отчёт',
    brief: 'Отчёт',
    summary: 'Отчёт',
    kind: 'page',
    nodes: [],
    capabilities: [],
  };
  const review = {
    candidates: [ui],
    discover: vi.fn(async () => {}),
    read: vi.fn(async (path: string) => (path === ui ? view.split('\n') : undefined)),
  };
  const source: CorpusSource = {
    pages: [page],
    lines: () => code.split('\n'),
    slice: () => code,
    review,
  };
  const complete = vi.fn<(params: CompleteParams) => Promise<string>>();
  const llm = { complete, completeFull: vi.fn(), stream: vi.fn() } as Llm;
  const context = { source, citations, llm, config, question, emit: vi.fn(), account: vi.fn() };
  return { context, complete, citations, review };
}

describe('Уточнение по замечаниям Критика', () => {
  it('передаёт в продолжение только доступные участки, которые не удалось дочитать', async () => {
    const { context, complete, citations, review } = setup();
    review.read.mockResolvedValue(undefined);
    complete.mockResolvedValueOnce(
      JSON.stringify({
        verdicts: [
          {
            ...need,
            id: 1,
            read: [
              { path: ui, fromLine: 30, toLine: 300 },
              { path: '../unknown.ts', fromLine: 1 },
              { path: vm, fromLine: 2, toLine: 2 },
            ],
          },
        ],
      }),
    );
    await reviewDiagnosis({ ...context, text: unclear });
    const report = citations.report(unclear, question)!;
    expect(report.details?.read).toEqual([{ path: ui, fromLine: 30, toLine: 229 }]);
    expect(report.continuation).toContain(question);
    expect(report.continuation).toContain(ui + ':30–229');
    expect(report.continuation).toContain(gaps[0]);
    expect(report.continuation).toContain(unclear);
    expect(report.continuation).not.toMatch(/unknown|Проверяю запросы Критика/);
    expect(citations.report(unclear, report.continuation!)?.continuation).toBe(report.continuation);
  });

  it('сохраняет проверяемый вердикт рядом с повреждённым, но не принимает неоднозначный дубль', async () => {
    const { context, complete, citations } = setup();
    complete.mockResolvedValueOnce(
      JSON.stringify({
        verdicts: [
          vote(1, 'S1', call),
          { id: 2, status: 'refuted' },
          vote(3, 'S1', call),
          { id: '3', status: 'refuted' },
        ],
      }),
    );
    await reviewDiagnosis({
      ...context,
      text: [claim, unclear, 'Страница передаёт данные в компонент.'].join('\n\n'),
    });
    const report = citations.verification.report()!;
    expect(report.confirmed.map((c) => c.claim)).toEqual([claim]);
    expect(report.refuted).toEqual([]);
    expect(report.details?.checked).toBe(1);
    expect(report.details?.claims).toEqual([
      expect.stringContaining('Не удалось разобрать оценку'),
      expect.stringContaining('несколько оценок'),
    ]);
  });

  it.each(['chat', 'reasoning', 'short'] as const)(
    'оставляет проверенное уточнение в отчёте и сохраняет исходный ответ, %s',
    async (mode) => {
      const { context, complete, review } = setup();
      const events: ChatEvent[] = [];
      let reviews = 0;
      const prompts: string[] = [];
      const draft = claim + ' ' + suggestion + '\n\n' + unclear;
      context.llm.stream = async (_, emit) => {
        emit(draft);
        return { text: draft, stop: 'stop' };
      };
      complete.mockImplementation(async ({ messages }) => {
        const system = messages[0]!.content;
        if (system.includes('поисковые запросы')) return JSON.stringify({ queries: ['Отчёт'] });
        if (system.includes('методолог'))
          return JSON.stringify({
            thesis: 'Проверка',
            sections: [{ title: 'UI', question, queries: ['Отчёт'] }],
          });
        prompts.push(messages.at(-1)!.content);
        if (system.includes('Ты автор ответа'))
          return JSON.stringify({ revisions: [{ id: 1, text: correction }] });
        if (system.includes('Критик'))
          return JSON.stringify({
            verdicts:
              ++reviews === 1
                ? [vote(1, 'S1', call), need]
                : [
                    {
                      id: 1,
                      status: 'supported',
                      reason: 'Компонент получает список и проверяет длину.',
                      evidence: [
                        { source: 'S2', quote: call },
                        { source: 'S1', quote: label },
                      ],
                    },
                  ],
          });
        throw Error('Не предусмотрен');
      });
      await runChat({
        mode,
        source: context.source,
        question,
        config,
        llm: context.llm,
        map: buildCorpusMap(context.source.pages),
        prepared: { paths: [vm], rounds: 1, calls: 0, chars: 0, sufficiency: assessment },
        emit: (e) => events.push(e),
      });
      expect(review.discover).toHaveBeenCalledOnce();
      expect(review.read).toHaveBeenCalledExactlyOnceWith(ui);
      expect(prompts).toHaveLength(3);
      expect(prompts[0]).toContain(ui);
      expect(prompts[0]).not.toContain(suggestion);
      expect(prompts[1]).toContain(label);
      expect(prompts[2]).toContain(correction);
      const done = events.at(-1);
      expect(done).toMatchObject({
        type: 'done',
        partial: true,
        sources: [vm, ui],
        usage: { pages: 2 },
        verification: {
          confirmed: [
            { claim, path: vm },
            { claim: correction, path: vm, additional: [{ path: ui, quote: label, fromLine: 2 }] },
          ],
          details: {
            questions: gaps,
            claims: [expect.stringContaining(unclear)],
            limits: [],
            citations: [],
            followUps: expect.arrayContaining([expect.stringContaining('подтверждено уточнение')]),
          },
          basis: expect.arrayContaining([
            expect.objectContaining({
              path: ui,
              kind: 'review',
              quote: expect.stringContaining(label),
            }),
          ]),
        },
      });
      const output = events.find((e) => e.type === 'answer-done' || e.type === 'section-done');
      expect(JSON.stringify(output)).not.toContain(correction);
      expect(JSON.stringify(output)).toContain(unclear);
      expect(
        events.filter((e) => e.type === 'answer-done' || e.type === 'section-done'),
      ).toHaveLength(1);
      expect(events.indexOf(output!)).toBeLessThan(
        events.findIndex(
          (e) => e.type === 'stage' && e.note.includes('Критик сверяет') && e.verification === true,
        ),
      );
    },
  );
  it.each([false, true])(
    'не публикует исправление, если в нём не сходятся свидетельства (подмена = %s)',
    async (bad) => {
      const { context, complete, citations } = setup();
      const evidence = [{ source: 'S1', quote: label }];
      if (bad) evidence.push({ source: 'S2', quote: 'return elsewhere();' });
      complete
        .mockResolvedValueOnce(JSON.stringify({ verdicts: [{ ...need, id: 1 }] }))
        .mockResolvedValueOnce(JSON.stringify({ revisions: [{ id: 1, text: correction }] }))
        .mockResolvedValueOnce(
          JSON.stringify({
            verdicts: [{ id: 1, status: 'supported', reason: 'Видно.', evidence }],
          }),
        );
      const check = await reviewDiagnosis({ ...context, text: unclear });
      expect(check.text).toBe(unclear);
      expect(citations.verification.report()?.confirmed).toEqual([]);
      expect(complete).toHaveBeenCalledTimes(3);
    },
  );
  it('пропускает уже показанный участок, недоступный путь и повторное чтение', async () => {
    const { context, complete, review, citations } = setup();
    complete.mockResolvedValueOnce(
      JSON.stringify({
        verdicts: [
          { ...need, id: 1, read: [{ path: vm, fromLine: 2, toLine: 2 }, { path: '../other.ts' }] },
        ],
      }),
    );
    await reviewDiagnosis({ ...context, text: unclear });
    expect(review.read).not.toHaveBeenCalled();
    expect(complete).toHaveBeenCalledOnce();
    expect(citations.verification.report()?.details).toMatchObject({
      limits: [expect.stringContaining('путей')],
      followUps: expect.arrayContaining([expect.stringContaining('Повтор уже проверенных строк')]),
    });
  });
  it('показывает опровержение и отдельно проверяет предлагаемое исправление перед публикацией', async () => {
    const { context, complete, citations } = setup();
    const wrong = 'Компонент не получает данные.';
    const corrected = 'В компонент передаётся список items.';
    complete
      .mockResolvedValueOnce(
        JSON.stringify({
          verdicts: [
            {
              ...vote(1, 'S1', call),
              status: 'refuted',
              correction: corrected,
              answers: [1],
            },
          ],
        }),
      )
      .mockResolvedValueOnce(
        JSON.stringify({ verdicts: [{ ...vote(1, 'S1', call), answers: [1, 44] }] }),
      );
    const result = await reviewDiagnosis({ ...context, text: wrong });
    expect(result.text).toBe(wrong);
    expect(result.rejected).toBe(true);
    expect(citations.verification.report()).toMatchObject({
      confirmed: [{ claim: corrected, reason: expect.stringContaining(wrong) }],
      refuted: [{ claim: wrong }],
      unresolved: [],
      details: { covered: [{ question: gaps[0], claim: corrected }], questions: [] },
    });
    expect(complete).toHaveBeenCalledTimes(2);
  });
  it('не засчитывает ответ на вопрос при подмене строки и сохраняет ограничение', async () => {
    const { context, complete, citations } = setup();
    complete.mockResolvedValueOnce(
      JSON.stringify({
        verdicts: [{ ...vote(1, 'S1', 'return someOtherFunction()'), answers: [1] }],
      }),
    );
    await reviewDiagnosis({ ...context, text: claim });
    expect(citations.verification.report()?.details?.questions).toEqual(gaps);
    expect(citations.verification.report()?.details?.covered).toBeUndefined();
  });
  it('отмена во время добора прекращает проверку и запись результата', async () => {
    const { context, complete, review } = setup();
    complete.mockResolvedValueOnce(JSON.stringify({ verdicts: [{ ...need, id: 1 }] }));
    review.read.mockRejectedValueOnce(new DOMException('Прервано', 'AbortError'));
    await expect(reviewDiagnosis({ ...context, text: unclear })).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(complete).toHaveBeenCalledOnce();
  });
  it('оставляет верные предложения и пункты рядом с ошибками адресов', () => {
    const { citations } = setup();
    const checked = citations.check(
      'Вызов `src/AskParts.tsx:2`. Несуществующий `no.ts:1`.\n\n- Надёжное.\n- Выдуманное [E8].',
    );
    expect(checked.text).toContain('Вызов');
    expect(checked.text).toContain('Надёжное');
    expect(checked.text).toContain('Несуществующий');
    expect(checked.text).toContain('Выдуманное');
    expect(citations.verification.report()?.details?.citations).toHaveLength(2);
  });
  it('отделяет текст объявления в показанном фрагменте от смыслового вердикта', () => {
    const citations = new Citations();
    citations.local(
      [
        { path: vm, raw: code, rendered: code },
        { path: ui, raw: view, rendered: view },
      ],
      code,
    );
    const report = citations.report('Вызов renderReport.', 'Зачем renderReport?');
    expect(report).toMatchObject({
      basis: [
        {
          path: vm,
          kind: 'answer',
          fromLine: 1,
          toLine: 1,
          observation: expect.stringContaining('function renderReport'),
        },
      ],
      confirmed: [],
      details: { checked: 0 },
    });
  });
});
