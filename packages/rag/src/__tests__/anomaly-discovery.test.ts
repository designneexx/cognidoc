import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AtomicNode, NodeGraph } from '@cognidoc/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GraphSnapshot } from '../anomalies/catalog';
import { discover } from '../anomalies/discover';
import { anomalySnapshot } from '../anomalies/history';
import { StaleSignal } from '../anomalies/sources';
import { loadRagConfig } from '../config';
import type { DocIndex } from '../index-store';
import type { CompleteParams } from '../llm';

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
const question = 'Попробуй проанализировать ответы Спроси Вики на возможные баги';
const quote = 'return history.slice(-turns);';
const code = '// цены\r\nfunction historyMessages(history,turns) {\r\n  ' + quote + '\r\n}';
const finding = {
  source: 'S1',
  quote,
  condition: 'Если turns равен нулю',
  risk: 'могут вернуться все сообщения',
  check: 'Передать ноль с непустой историей',
  alternative: 'Настройка может исключать ноль',
};
const router = { paths: ['session.ts'], queries: ['wiki chat historyMessages'] };
const observation = {
  source: 'S1',
  quote,
  status: 'supported',
  statement: 'При нуле срез начинается с первого элемента',
  reason: 'Передаётся отрицательный ноль',
};
async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'anomaly-discovery-'));
  roots.push(root);
  const graph: NodeGraph = {
    version: 1,
    projectId: 'cars',
    nodes: [],
    documentation: [],
    explicit: [],
    hypotheses: [],
    anomalies: [],
    limitations: [],
  };
  const doc: GraphSnapshot = {
    graph,
    generatedAt: '2026-12-24',
    hashes: {},
    generation: 'publication',
    snapshot: 'snapshot',
  };
  async function add(path: string, text: string, props: Partial<AtomicNode> = {}) {
    await writeFile(join(root, path), text);
    doc.hashes[path] = createHash('sha256').update(text).digest('hex');
    graph.nodes.push({
      id: path,
      projectId: 'cars',
      name: path.split('.')[0]!,
      relPath: path,
      hash: 'hash',
      fromLine: 1,
      toLine: text.split('\n').length,
      kind: 'функция',
      declaration: '',
      incomplete: false,
      ...props,
    });
  }
  await add('session.ts', code, { name: 'historyMessages', fromLine: 2 });
  const search = vi.fn(async () => ({ generation: 'publication', pages: [], fragments: [] }));
  const index = {
    searcher: { search, invalidate: vi.fn() },
    config: { projectId: 'galaxy-1' },
  } as unknown as DocIndex;
  const controller = new AbortController();
  const config = loadRagConfig({
    models: { router: 'router', answer: 'answer', heavy: 'review' },
    contextTokens: 32768,
  });
  const complete = vi.fn<(p: CompleteParams) => Promise<string>>(async ({ model }) =>
    JSON.stringify(model === 'router' ? router : { findings: [finding] }),
  );
  const input = {
    root,
    doc,
    index,
    signal: controller.signal,
    config,
    topic: { question, previous: '', paths: [] as string[] },
    stage: vi.fn(),
    llm: { complete },
  };
  return { input, add, complete, search, controller };
}
describe('Поиск аномалий по вопросу', () => {
  it('работает с пустой статикой и без карточек, путь и номер строки определяются по цитате', async () => {
    const { input, complete, search } = await setup();
    const result = await discover(input);
    expect(result).toMatchObject({
      paths: ['session.ts'],
      partial: false,
      signals: [
        {
          id: 'node:session.ts',
          kind: 'manual',
          observation: expect.stringContaining('нулю'),
          evidence: [{ fromLine: 3, toLine: 3, excerpt: quote, relPath: 'session.ts' }],
        },
      ],
    });
    expect(complete.mock.calls.map(([p]) => p.model)).toEqual(['router', 'review']);
    expect(search).toHaveBeenCalledWith(question, 14);
    expect(input.doc.graph.anomalies).toEqual([]);
    expect(complete.mock.calls[1]![0].messages[1]!.content).toContain(quote);
  });
  it('находит имя функции по переформулированному запросу при сбое индекса', async () => {
    const { input, search, complete } = await setup();
    search.mockRejectedValueOnce(Error('offline'));
    complete.mockResolvedValueOnce(JSON.stringify({ queries: ['historyMessages'] }));
    expect((await discover(input)).signals).toHaveLength(1);
  });
  it('сохраняет фокус прошлого поиска и не читает посторонние файлы из ответа модели', async () => {
    const { input, add, complete } = await setup();
    await add('other.ts', 'const forbidden = true', { external: true });
    await add('.env', 'PRIVATE_TEXT');
    input.topic = { question: 'А если ноль?', previous: 'Проверь историю', paths: ['session.ts'] };
    complete.mockResolvedValueOnce(
      JSON.stringify({ paths: ['.env', 'other.ts', '../file', 'missing.ts'] }),
    );
    const result = await discover(input);
    expect(result.paths).toEqual(['session.ts']);
    const messages = complete.mock.calls[1]![0].messages[1]!.content;
    expect(messages).toContain('Проверь историю');
    expect(messages).not.toMatch(/PRIVATE_TEXT|forbidden/);
  });
  it.each([
    { source: 'S42' },
    { quote: 'return history.slice(0);' },
    { quote: 'historyMessages(0)' },
    { risk: 'Причина в ghost.ts:99' },
  ])('не принимает подложное свидетельство %o', async (change) => {
    const { input, complete } = await setup();
    complete
      .mockResolvedValueOnce(JSON.stringify(router))
      .mockResolvedValue(JSON.stringify({ findings: [{ ...finding, ...change }] }));
    const result = await discover(input);
    expect(result.signals).toHaveLength(0);
    expect(result.partial).toBe(true);
    expect(complete).toHaveBeenCalledTimes(3);
  });
  it('не принимает цитату из середины длинного узла, если модель её не видела', async () => {
    const { input, add, complete } = await setup();
    await add('huge.ts', 'a'.repeat(9200) + quote + 'b'.repeat(9200));
    input.topic.question = 'Проверь huge.ts';
    input.config.maxPages = 1;
    const result = await discover(input);
    expect(result.paths).toEqual(['huge.ts']);
    expect(complete.mock.calls[1]![0].messages[1]!.content).not.toContain(quote);
    expect(result.signals).toEqual([]);
  });
  it('дочитывает вызывающий код и снимает гипотезу, если он исключает ноль', async () => {
    const { input, add, complete } = await setup();
    await add('consumer.ts', 'function consume(v,n){return n ? historyMessages(v,n) : [];}');
    input.doc.graph.explicit.push({
      kind: 'calls',
      from: 'consumer.ts',
      to: 'session.ts',
      reference: 'historyMessages',
      line: 1,
      status: 'resolved',
    });
    complete
      .mockResolvedValueOnce(JSON.stringify(router))
      .mockResolvedValueOnce(
        JSON.stringify({ findings: [finding], read: ['consumer.ts', 'consumer.ts'] }),
      )
      .mockResolvedValueOnce(JSON.stringify({ findings: [] }));
    const result = await discover(input);
    expect(result.paths).toEqual(['session.ts', 'consumer.ts']);
    expect(complete.mock.calls[2]![0].messages[1]!.content).toContain('return n ?');
    expect(complete.mock.calls[2]![0].messages[1]!.content).toContain(finding.risk);
    expect(result.signals).toEqual([]);
    expect(result.audit?.steps).toMatchObject([
      { stage: 'route', calls: 1, reads: [{ path: 'session.ts', status: 'read' }] },
      {
        stage: 'inspect',
        calls: 1,
        checks: [{ status: 'hypothesis' }],
        reads: [{ path: 'consumer.ts', status: 'read', via: 'request' }],
      },
      { stage: 'reread', calls: 1, checks: [] },
    ]);
    expect(result.partial).toBe(true);
    expect(complete).toHaveBeenCalledTimes(3);
  });
  it('хранит наблюдения отдельно от дефектов и передаёт в историю только сверенные цитаты', async () => {
    const { input, complete } = await setup();
    complete.mockResolvedValueOnce(JSON.stringify(router)).mockResolvedValueOnce(
      JSON.stringify({
        findings: [],
        checks: [
          observation,
          { ...observation, status: 'refuted', statement: 'При нуле возвращается пустой массив' },
          {
            ...observation,
            status: 'unknown',
            statement: 'Настройка допускает ноль',
            reason: 'Не видно проверки параметра',
          },
          { ...observation, quote: 'fake line number' },
        ],
      }),
    );
    const result = await discover(input);
    expect(result.signals).toEqual([]);
    expect(result.partial).toBe(true);
    expect(result.audit?.steps.at(-1)).toMatchObject({
      fragments: [
        { path: 'session.ts', node: 'historyMessages', fromLine: 2, toLine: 4, partial: false },
      ],
      checks: [
        { status: 'supported', evidence: { source: 'S1', quote, fromLine: 3, toLine: 3 } },
        { status: 'refuted', evidence: { source: 'S1', quote } },
        { status: 'unknown' },
        { status: 'rejected', reason: expect.stringContaining('отсутствует') },
      ],
    });
    const turn = {
      question,
      createdAt: '2026-12-24',
      elapsedMs: 25,
      calls: 2,
      tokenCeiling: 100,
      results: [result],
    };
    const saved = anomalySnapshot.parse({ revision: 1, turns: [turn] });
    expect(saved.turns[0]).toEqual(turn);
    expect(JSON.stringify(saved)).not.toContain('fake line number');
    saved.turns[0]!.results[0]!.audit!.steps.at(-1)!.checks[0]!.evidence!.source = 'S99';
    expect(anomalySnapshot.safeParse(saved).success).toBe(false);
  });
  it('при пустом результате без соседей один раз запрашивает основание даже при отсутствии гипотез', async () => {
    const { input, complete } = await setup();
    complete
      .mockResolvedValueOnce(JSON.stringify(router))
      .mockResolvedValueOnce(JSON.stringify({ findings: [] }))
      .mockResolvedValueOnce(JSON.stringify({ findings: [], checks: [observation] }));
    const result = await discover(input);
    expect(complete).toHaveBeenCalledTimes(3);
    expect(result.signals).toEqual([]);
    expect(result.audit?.steps.at(-1)).toMatchObject({
      stage: 'retry',
      checks: [{ status: 'supported' }],
    });
    expect(result.partial).toBe(false);
  });
  it('при пустом поиске проверяет ближайшего потребителя по графу', async () => {
    const { input, add, complete } = await setup();
    await add('consumer.ts', 'function consume(v,n){return n ? historyMessages(v,n) : [];}');
    input.doc.graph.explicit.push({
      kind: 'calls',
      from: 'consumer.ts',
      to: 'session.ts',
      reference: 'historyMessages',
      line: 1,
      status: 'resolved',
    });
    complete
      .mockResolvedValueOnce(JSON.stringify(router))
      .mockResolvedValueOnce(JSON.stringify({ findings: [] }))
      .mockResolvedValueOnce(
        JSON.stringify({
          findings: [],
          checks: [
            {
              ...observation,
              source: 'S2',
              quote: 'return n ? historyMessages(v,n) : [];',
              statement: 'Потребитель исключает ноль',
              reason: 'Проверка перед вызовом',
            },
          ],
        }),
      );
    const result = await discover(input);
    expect(result.paths).toEqual(['session.ts', 'consumer.ts']);
    expect(result.partial).toBe(false);
    expect(result.audit?.steps[1]?.reads).toEqual([
      { path: 'consumer.ts', via: 'graph', status: 'read' },
    ]);
    expect(result.audit?.steps[2]?.checks).toMatchObject([
      { status: 'supported', evidence: { source: 'S2' } },
    ]);
  });
  it('использует доступные круги поиска, объясняет ограничения и не повторяет прочитанное', async () => {
    const { input, add, complete } = await setup();
    await add('consumer.ts', 'function consume(v,n){return historyMessages(v,n);}');
    await add('lookup.ts', 'const lookup = 42;');
    await add('zero.ts', 'const zero = 0;');
    input.config.maxRounds = 3;
    complete
      .mockResolvedValueOnce(JSON.stringify(router))
      .mockResolvedValueOnce(JSON.stringify({ findings: [], read: ['consumer.ts'] }))
      .mockResolvedValueOnce(JSON.stringify({ findings: [], read: ['lookup.ts'] }))
      .mockResolvedValueOnce(
        JSON.stringify({
          findings: [],
          read: ['zero.ts', 'session.ts', 'missing.ts', '../other.ts'],
        }),
      );
    const result = await discover(input);
    expect(result.paths).toEqual(['session.ts', 'consumer.ts', 'lookup.ts']);
    expect(complete).toHaveBeenCalledTimes(4);
    expect(result.partial).toBe(true);
    expect(result.audit?.steps.at(-1)?.reads).toMatchObject([
      { path: 'zero.ts', status: 'rounds' },
      { path: 'session.ts', status: 'repeat' },
      { path: 'missing.ts', status: 'outside' },
      { path: 'Недопустимый путь', status: 'outside' },
    ]);
  });
  it('фиксирует обрезку блока после укладки в окно и отличает повтор ошибки цитаты от дочитывания', async () => {
    const { input, add, complete } = await setup();
    const hidden = 'return notVisible();';
    await add('window.ts', 'function window(){\n' + ' '.repeat(4800) + hidden + '\n}');
    input.config.contextCharBudget = 3200;
    input.config.maxPages = 1;
    input.topic.question = 'Проверь window.ts';
    complete
      .mockResolvedValueOnce(JSON.stringify({ paths: ['window.ts'] }))
      .mockResolvedValue(
        JSON.stringify({ findings: [], checks: [{ ...observation, quote: hidden }] }),
      );
    const result = await discover(input);
    expect(complete.mock.calls[1]![0].messages[1]!.content).not.toContain(hidden);
    expect(result.audit?.steps.at(-1)).toMatchObject({
      stage: 'retry',
      outcome: 'invalid',
      checks: [{ status: 'rejected' }],
      fragments: [{ path: 'window.ts', fromLine: 1, toLine: 2, partial: true }],
    });
    expect(JSON.stringify(result)).not.toContain(hidden);
  });
  it('различает ошибку модели и слишком маленький бюджет, не сохраняет текст исключения', async () => {
    const { input, complete } = await setup();
    complete
      .mockResolvedValueOnce(JSON.stringify(router))
      .mockRejectedValue(new Error('secret-from-provider'));
    const failed = await discover(input);
    expect(failed.audit?.steps.at(-1)?.outcome).toBe('unavailable');
    expect(JSON.stringify(failed)).not.toContain('secret-from-provider');
    input.config.contextCharBudget = 1;
    input.topic.question = 'Проверь session.ts';
    complete.mockClear();
    const tiny = await discover(input);
    expect(tiny.audit?.steps.at(-1)).toMatchObject({
      stage: 'inspect',
      outcome: 'budget',
      calls: 0,
      fragments: [],
    });
    expect(complete).not.toHaveBeenCalled();
  });
  it('оставляет явный пробел при исчерпании лимита, повторного чтения нет', async () => {
    const { input, complete } = await setup();
    input.config.maxRounds = 1;
    complete
      .mockResolvedValueOnce(JSON.stringify(router))
      .mockResolvedValueOnce(JSON.stringify({ findings: [], read: ['session.ts', 'gone.ts'] }));
    expect(await discover(input)).toMatchObject({
      partial: true,
      signals: [],
      summary: expect.stringContaining('незакрытые'),
    });
    expect(complete).toHaveBeenCalledTimes(2);
  });
  it('пропускает устаревшие исходники, а при правке во время поиска отбрасывает весь ответ', async () => {
    const { input, complete } = await setup();
    await writeFile(join(input.root, 'session.ts'), code + '// change');
    expect(await discover(input)).toMatchObject({ partial: true, paths: [], signals: [] });
    expect(complete).toHaveBeenCalledOnce();
    await writeFile(join(input.root, 'session.ts'), code);
    complete.mockResolvedValueOnce(JSON.stringify(router)).mockImplementationOnce(async () => {
      await writeFile(join(input.root, 'session.ts'), code + '// changed');
      return JSON.stringify({ findings: [finding] });
    });
    await expect(discover(input)).rejects.toBeInstanceOf(StaleSignal);
  });
  it('передаёт отмену модели и не начинает повторные запросы', async () => {
    const { input, complete, controller } = await setup();
    complete.mockImplementationOnce(async ({ signal }) => {
      expect(signal).toBe(controller.signal);
      controller.abort();
      throw signal!.reason;
    });
    await expect(discover(input)).rejects.toMatchObject({ name: 'AbortError' });
    expect(complete).toHaveBeenCalledOnce();
  });
});
