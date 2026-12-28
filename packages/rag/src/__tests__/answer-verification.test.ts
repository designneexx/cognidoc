import { describe, expect, it, vi } from 'vitest';
import { Citations } from '../chat/citations';
import { reviewDiagnosis } from '../chat/diagnosis';
import type { ChatEvent } from '../chat/events';
import { withChatMetrics } from '../chat/metrics';
import { runChat } from '../chat/session';
import { Verification, verificationText } from '../chat/sufficiency';
import { createAnswerTranscript } from '../chat/transcript';
import { verifiedAnswer } from '../chat/verifiedAnswer';
import { loadRagConfig } from '../config';
import type { CorpusPage } from '../corpus/types';
import type { Llm } from '../llm';
import { buildCorpusMap } from '../retrieve/map';

const config = loadRagConfig({
  models: { router: 'router', answer: 'answer', heavy: 'critic' },
  contextTokens: 32768,
});
const path = 'src/price.ts';
const code = 'export function price(a: number) {\n  return a * 2;\n}';
const page: CorpusPage = {
  path,
  title: 'Цена',
  summary: 'Цена',
  text: 'Цена',
  brief: 'Цена',
  kind: 'page',
  capabilities: [],
  nodes: [],
  raw: code,
  rawState: 'ok',
};
const source = { pages: [page], lines: () => code.split('\n'), slice: () => code };
const claim = 'Функция удваивает цену.';
const incorrect = 'Множитель равен трём.';
const evidence = {
  id: 1,
  status: 'supported',
  source: 'S1',
  quote: 'return a * 2;',
  reason: 'Аргумент умножается на два.',
};
const limiting = {
  status: 'insufficient',
  reason: 'research_file_limit',
  gaps: ['Как результат округляется в интерфейсе?'],
} as const;

describe('Прозрачность итогового ответа', () => {
  it('фиксирует текст до Критика и не присылает замену после опровержения', async () => {
    const events: ChatEvent[] = [];
    const draft = 'Цена утраивается [E1].\n\nНеверная метка [E77].';
    const text = draft.replace('[E1]', '`src/price.ts`');
    await withChatMetrics((metrics) =>
      verifiedAnswer(
        { recheck: async () => false },
        async (_, emit) =>
          runChat({
            question: 'Цена?',
            source,
            map: buildCorpusMap(source.pages),
            config,
            llm: {
              completeFull: vi.fn(),
              complete: async ({ messages }) => {
                if (messages[0]!.content.includes('поисковые запросы'))
                  return '{"queries":["цена"]}';
                return JSON.stringify({ verdicts: [{ ...evidence, status: 'refuted' }] });
              },
              stream: async (_, send) => {
                send(draft);
                return { text: draft, stop: 'stop' };
              },
            },
            prepared: {
              paths: [path],
              calls: 0,
              rounds: 1,
              chars: 0,
              sufficiency: { ...limiting, gaps: [] },
            },
            emit,
          }),
        (event) => events.push(event),
        metrics,
        new AbortController().signal,
      ),
    );
    const stage = events.findIndex(
      (e) => e.type === 'stage' && e.note.startsWith('Критик сверяет'),
    );
    expect(stage).toBeGreaterThan(0);
    expect(events.slice(0, stage)).toContainEqual({ type: 'answer-done', text });
    expect(events.slice(stage).map((e) => e.type)).toEqual(['stage', 'done']);
    expect(events.at(-1)).toMatchObject({
      partial: true,
      verification: {
        refuted: [{ claim: 'Цена утраивается `src/price.ts`.' }],
        details: {
          citations: [expect.stringContaining('[E77]')],
          followUps: [expect.stringContaining('Критик сверяет')],
        },
      },
    });
  });

  it.each(['chat', 'reasoning', 'short'] as const)(
    'отделяет проверку тезисов от полноты подготовленного материала в %s',
    async (mode) => {
      const events: ChatEvent[] = [];
      const transcript = createAnswerTranscript();
      const critique = vi.fn(() =>
        JSON.stringify({
          verdicts: [
            evidence,
            { ...evidence, id: 2, status: 'refuted', reason: 'Вместо трёх в выражении стоит два.' },
            {
              ...evidence,
              id: 3,
              status: 'insufficient_evidence',
              quote: '',
              reason: 'Не показан потребитель.',
            },
          ],
        }),
      );
      const llm: Llm = {
        completeFull: vi.fn(),
        complete: async ({ messages }) => {
          const system = messages[0]!.content;
          if (system.includes('Критик')) return critique();
          if (system.includes('поисковые запросы')) return JSON.stringify({ queries: ['цена'] });
          if (system.includes('методолог'))
            return JSON.stringify({
              thesis: 'Цена',
              sections: [{ title: 'Расчёт', question: 'Что?', queries: ['цена'] }],
            });
          throw Error('Непредусмотренный вызов');
        },
        stream: async (_, send) => {
          const text = [claim, incorrect, 'Интерфейс округляет результат.'].join('\n\n');
          send(text);
          return { text, stop: 'stop' };
        },
      };
      await runChat({
        question: 'Как рассчитывается цена?',
        mode,
        source,
        map: buildCorpusMap(source.pages),
        config,
        llm,
        prepared: {
          paths: [path],
          calls: 0,
          chars: 0,
          rounds: 2,
          limitation: 'внутренняя диагностика',
          sufficiency: { ...limiting, gaps: [...limiting.gaps] },
        },
        emit: (event) => {
          events.push(event);
          transcript.accept(event);
        },
      });
      const done = events.at(-1);
      expect(done).toMatchObject({
        type: 'done',
        partial: true,
        verification: {
          reason: 'research_file_limit',
          status: 'insufficient',
          confirmed: [{ claim, path, fromLine: 2, toLine: 2, quote: evidence.quote }],
          refuted: [{ claim: incorrect, path, fromLine: 2, toLine: 2, quote: evidence.quote }],
          unresolved: [
            limiting.gaps[0],
            expect.stringMatching(/округляет.+Не показан потребитель/),
          ],
        },
      });
      expect(critique).toHaveBeenCalledOnce();
      expect(transcript.text()).not.toContain('лимит новых файлов');
      expect(transcript.text()).not.toContain('внутренняя диагностика');
      expect(transcript.text()).toContain(incorrect);
      expect(events.at(-1)).toMatchObject({
        verification: {
          explanation: expect.stringContaining('лимит новых файлов'),
          continuation: expect.stringContaining(incorrect),
        },
      });
      if (done?.type !== 'done') throw Error('Нет итога');
      const output = verificationText(done.verification!);
      expect(output).toContain('src/price.ts:2');
      expect(output).toContain(incorrect);
    },
  );

  async function check(raw: string, verdicts: (typeof evidence)[], text = claim, numbered = true) {
    const citations = new Citations();
    citations.verification.assessment = { ...limiting, gaps: [] };
    citations.local([{ path, rendered: raw, raw, numbered, first: 23 }], raw);
    const llm = {
      complete: vi.fn().mockResolvedValue(JSON.stringify({ verdicts })),
    } as unknown as Llm;
    const final = await reviewDiagnosis({
      text,
      question: 'Как?',
      citations,
      llm,
      config,
      emit: vi.fn(),
      account: vi.fn(),
    });
    return { report: citations.verification.report()!, final };
  }

  it('не подтверждает тезис по одноимённому файлу в корне или за границей окна', async () => {
    const citations = new Citations();
    citations.verification.assessment = { ...limiting, gaps: [] };
    const raw = ' '.repeat(35_000) + code;
    citations.local(
      [
        { path, raw, rendered: raw },
        { path: 'price.ts', raw: code, rendered: code },
      ],
      raw,
    );
    const review = async (source: string) => {
      const llm = {
        complete: vi
          .fn()
          .mockResolvedValue(JSON.stringify({ verdicts: [{ ...evidence, source }] })),
      } as unknown as Llm;
      await reviewDiagnosis({
        text: 'В src/price.ts аргумент удваивается.',
        question: 'Как?',
        citations,
        llm,
        config,
        emit: vi.fn(),
        account: vi.fn(),
      });
      expect(llm.complete).toHaveBeenCalledOnce();
      expect(citations.verification.report()?.confirmed).toEqual([]);
    };
    await review('S1');
    await review('S2');
  });

  it('сохраняет отмену Критика, а обычный отказ не раскрывает диагностический текст', async () => {
    const citations = new Citations();
    citations.verification.assessment = { ...limiting, gaps: [] };
    citations.local([{ path, raw: code, rendered: code }], code);
    const abort = new DOMException('cancel', 'AbortError');
    const llm = {
      complete: vi
        .fn()
        .mockRejectedValueOnce(abort)
        .mockRejectedValueOnce(new Error('internal provider detail')),
    } as unknown as Llm;
    const review = () =>
      reviewDiagnosis({
        text: claim,
        question: 'Как?',
        citations,
        llm,
        config,
        emit: vi.fn(),
        account: vi.fn(),
      });
    await expect(review()).rejects.toBe(abort);
    expect(citations.verification.report()?.unresolved).toEqual([]);
    await review();
    const report = citations.verification.report();
    expect(report?.unresolved).toEqual(['Не удалось выполнить запрос к Критику.']);
    expect(JSON.stringify(report)).not.toContain('internal provider detail');
  });

  it('берёт номера из inspect и начала дочитанного фрагмента, без служебных подписей', async () => {
    const raw = '9: // init\n…\n108:   return a * 2;\n109: }\n[Показаны отдельные строки]';
    expect((await check(raw, [evidence])).report.confirmed[0]).toMatchObject({
      path,
      fromLine: 108,
      toLine: 108,
    });
    expect((await check(code, [evidence], claim, false)).report.confirmed[0]).toMatchObject({
      fromLine: 24,
      toLine: 24,
    });
    const quote = 'return a * 2;\n}';
    expect((await check(raw, [{ ...evidence, quote }])).report.confirmed[0]).toMatchObject({
      fromLine: 108,
      toLine: 109,
    });
  });

  it.each([
    ['придуманная цитата', '108: return 0;', [{ ...evidence, status: 'refuted' }]],
    [
      'не найдено',
      '108: return a * 2;',
      [{ ...evidence, status: 'refuted', reason: 'Вызов не найден.' }],
    ],
    ['разрыв', '1: return a\n…\n45: * 2;', [{ ...evidence, quote: 'return a\n\n* 2;' }]],
    ['повторяющаяся строка', '1: return a * 2;\n8: return a * 2;', [evidence]],
    ['противоречие', '108: return a * 2;', [evidence, { ...evidence, status: 'refuted' }]],
    ['нет исходника', '', [evidence]],
  ] as const)('не публикует оценку без однозначного основания — %s', async (_, raw, votes) => {
    const { report } = await check(raw, [...votes]);
    expect(report.confirmed).toEqual([]);
    expect(report.refuted).toEqual([]);
    expect(report.unresolved.length).toBeGreaterThan(0);
  });

  it('не подтверждает настоящий адрес кодом с другой строки', async () => {
    const { report } = await check(
      '1: const start = 0;\n2: return a * 2;',
      [evidence],
      'Формула в src/price.ts:1.',
    );
    expect(report.confirmed).toEqual([]);
  });

  it('не даёт выбрать удобную оценку из разных разделов', () => {
    const ledger = new Verification();
    const finding = {
      path,
      fromLine: 2,
      toLine: 2,
      quote: evidence.quote,
      reason: evidence.reason,
      claim,
    };
    ledger.record('confirmed', finding);
    ledger.record('refuted', { ...finding, path: 'other.ts' });
    ledger.record('confirmed', finding);
    expect(ledger.report()).toMatchObject({
      confirmed: [],
      refuted: [],
      unresolved: [expect.stringContaining('расходятся')],
    });
  });

  it('сбрасывает отчёт по устаревшему снимку вместе с ответом', async () => {
    const events: ChatEvent[] = [];
    await withChatMetrics((metrics) =>
      verifiedAnswer(
        { recheck: async () => true, sourceChecks: [{ path, status: 'unavailable' as const }] },
        async (_, send) => {
          send({ type: 'answer-done', text: claim });
          send({
            type: 'done',
            sources: [path],
            truncated: [],
            usage: { calls: 2, chars: 100, pages: 1, rounds: 1 },
            verification: {
              status: 'sufficient',
              reason: 'gate_sufficient',
              explanation: 'OK',
              unresolved: [],
              refuted: [],
              confirmed: [
                {
                  path,
                  claim,
                  fromLine: 2,
                  toLine: 2,
                  quote: evidence.quote,
                  reason: evidence.reason,
                },
              ],
            },
          });
        },
        (event) => events.push(event),
        metrics,
        new AbortController().signal,
      ),
    );
    expect(events.at(-1)).toMatchObject({
      type: 'done',
      verification: { reason: 'unstable_sources', confirmed: [], refuted: [], unresolved: [path] },
    });
    expect(JSON.stringify(events)).not.toContain(claim);
  });
});
