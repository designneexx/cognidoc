import { describe, expect, it, vi } from 'vitest';
import { Citations } from '../chat/citations';
import { reviewDiagnosis } from '../chat/diagnosis';
import type { ChatEvent } from '../chat/events';
import { loadRagConfig } from '../config';
import type { CompleteParams, Llm } from '../llm';
import { answer } from '../world/stream';

const config = loadRagConfig({ models: { answer: 'model' }, contextTokens: 32768 });
const code = 'return price / rate;';
const base = 'Расчёт делит цену на коэффициент.';
const claim =
  'Ошибка в price.ts:1 — деление на ноль при rate = 0 даёт бесконечность для price = 1.';
const ok = {
  id: 1,
  status: 'supported',
  reason: 'Оба аргумента заданы.',
  source: 'S1',
  quote: code,
};

function setup() {
  const citations = new Citations();
  citations.local([{ path: 'price.ts', rendered: code, raw: code }], code);
  const complete = vi.fn<(request: CompleteParams) => Promise<string>>(async () =>
    JSON.stringify({ verdicts: [ok] }),
  );
  const params = {
    text: base + '\n\n' + claim,
    question: 'Почему?',
    config,
    llm: { complete } as unknown as Llm,
    citations,
    emit: vi.fn(),
    account: vi.fn(),
  };
  return { complete, params };
}

describe('Проверка рискованных выводов Вики', () => {
  it('без диагностического тезиса не расходует запросы на критику', async () => {
    const { params, complete } = setup();
    for (const text of [
      base,
      'Причина ошибки не установлена.',
      '~~~ts\n// Ошибка в примере\n~~~',
    ]) {
      expect(await reviewDiagnosis({ ...params, text })).toEqual({ text, rejected: false });
    }
    expect(complete).not.toHaveBeenCalled();
  });
  it('требует вердикт и дословную цитату из показанного исходника', async () => {
    const { params } = setup();
    expect(await reviewDiagnosis(params)).toEqual({ text: params.text, rejected: false });
    for (const change of [
      { source: 'S12' },
      { quote: 'throw new Error()' },
      { status: 'refuted' },
      { id: 2 },
    ]) {
      const check = setup();
      check.complete.mockResolvedValue(JSON.stringify({ verdicts: [{ ...ok, ...change }] }));
      const result = await reviewDiagnosis(check.params);
      expect(result.rejected).toBe(true);
      expect(result.text).toContain(base);
      expect(result.text).toBe(check.params.text);
      expect(check.params.citations.verification.report()?.confirmed).toEqual([]);
    }
  });
  it('не повышает вывод о конкретной причине и ограничивает дополнительную работу на ответ', async () => {
    const { params, complete } = setup();
    const incident = await reviewDiagnosis({
      ...params,
      text: 'Точная причина ошибки в price.ts:1 — деление на ноль.',
    });
    expect(incident.rejected).toBe(true);
    await reviewDiagnosis(params);
    expect((await reviewDiagnosis(params)).rejected).toBe(true);
    expect(complete).toHaveBeenCalledTimes(2);
  });
  it('не смешивает предположение с причиной сбоя и сохраняет соседний блок кода', async () => {
    const { params } = setup();
    const fence = '~~~ts\n// Ошибка в примере\n~~~';
    const text = 'Причина ошибки не установлена. **Причина сбоя** — деление на ноль.\n' + fence;
    const final = await reviewDiagnosis({ ...params, text });
    expect(final.rejected).toBe(true);
    expect(final.text).toContain(fence);
    expect(final.text).toBe(text);
    expect(params.citations.verification.report()?.details?.claims).toEqual([
      expect.stringContaining('трассы выполнения'),
    ]);
  });
  it('обеспечивает повторную проверку в Мировой вселенной, включая изоляцию галактик', async () => {
    const events: ChatEvent[] = [];
    const text = base + '\n\nОшибка в [E1] из-за отрицательных цен.';
    await answer(
      { question: 'Почему?', mode: 'chat' },
      {
        partial: false,
        failures: [],
        hits: [
          {
            projectId: 'demo',
            galaxyName: 'cars',
            title: 'Cars',
            generation: 'g',
            path: 'price.ts',
            score: 1,
            localScore: 1,
            kind: 'page',
            sourceOffset: 0,
            text: '1: ' + code,
          },
          {
            projectId: 'spare',
            galaxyName: 'boats',
            title: 'Boats',
            generation: 'g',
            path: 'price.ts',
            score: 1,
            localScore: 1,
            kind: 'page',
            sourceOffset: 0,
            text: '1: ' + code,
          },
        ],
      },
      {
        provider: {
          complete: async ({ messages }) =>
            messages[0]!.content.includes('Критик')
              ? { text: JSON.stringify({ verdicts: [{ ...ok, source: 'S2' }] }) }
              : { text },
        },
      },
      config,
      new AbortController().signal,
      (e) => events.push(e),
    );
    const final = events.find((e) => e.type === 'answer-done');
    expect(final?.text).toContain(base);
    expect(final?.text).toContain('отрицательных');
    expect(events.at(-1)).toMatchObject({
      verification: { confirmed: [], details: { claims: [expect.stringContaining('цитату')] } },
    });
    expect(events.at(-1)).toMatchObject({ type: 'done', partial: true, usage: { calls: 2 } });
  });
});
