import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AnomalySignal, ChatRequest, NodeGraph } from '@cognidoc/contracts';
import type express from 'express';
import pg from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { investigate } from '../anomalies/investigate';
import { manualSignal, StaleSignal } from '../anomalies/sources';
import { loadRagConfig } from '../config';
import { migrate } from '../index-store/migrate';
import type { CompleteParams } from '../llm';
import { createApp } from '../server';
import type { Wiki } from '../wiki';

const roots: string[] = [];
const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
const code = 'function price(cost, discount) { return cost / discount; }';
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const generatedAt = '2026-12-27T01:00:00Z';
const expectation = 'Цена после скидки 25 % для 1000 должна быть 750.';
const approval = {
  observation: 'supported',
  rule: 'applicable',
  outcome: 'violated',
  reason: 'Результат отличается от явно заданного требования.',
  quote: 'return cost / discount;',
  refs: ['E1'],
};
const complete = async () => JSON.stringify(approval);

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'anomaly-test-'));
  roots.push(root);
  const relPath = 'price.ts';
  await writeFile(join(root, relPath), code);
  const graph: NodeGraph = {
    projectId: 'demo',
    version: 1,
    hypotheses: [],
    documentation: [],
    limitations: [],
    explicit: [],
    nodes: [
      {
        id: 'discount',
        name: 'price',
        kind: 'function',
        projectId: 'demo',
        relPath,
        fromLine: 1,
        toLine: 1,
        hash: 'atom-v1',
        declaration: 'price',
        incomplete: false,
      },
    ],
  };
  const candidate: AnomalySignal = {
    ...manualSignal(graph, 'discount')!,
    id: 'discount-case',
    title: 'Скидка',
    kind: 'arithmetic',
    basis: 'naming',
    observation: 'price(1000, 0.25) = 4000',
    expectation: 'Возможно, это цена после скидки.',
    alternatives: ['Возможно, аргумент является делителем.'],
  };
  graph.anomalies = [candidate];
  return {
    root,
    graph,
    hashes: { [relPath]: hash(code) },
    candidate,
    request: { generatedAt, id: candidate.id },
    signal: new AbortController().signal,
    config: loadRagConfig({
      models: { answer: 'analyst', router: 'planner', heavy: 'critic' },
      contextTokens: 32768,
    }),
    llm: { complete },
  };
}

describe('проверка аномалий', () => {
  it('отделяет статическое наблюдение от ожидания и причины даже при согласии двух моделей', async () => {
    const input = await fixture();
    const call = vi.fn<(params: CompleteParams) => Promise<string>>(async () =>
      JSON.stringify(approval),
    );
    const result = await investigate({ ...input, llm: { complete: call } });
    expect(result).toMatchObject({
      status: 'inconclusive',
      calls: 2,
      behavior: { status: 'supported' },
      expectation: { status: 'insufficient_evidence' },
      defect: { status: 'insufficient_evidence' },
      cause: { status: 'insufficient_evidence' },
    });
    expect(call.mock.calls.map(([p]) => p.model)).toEqual(['analyst', 'critic']);
    expect(call.mock.calls[1]![0].messages[1]!.content).not.toContain(approval.reason);
    expect(call.mock.calls[1]![0].messages[1]!.content).toContain(code);
  });
  it('подтверждает только расхождение с заданным требованием, инцидент по-прежнему неизвестен', async () => {
    const input = await fixture();
    const result = await investigate({ ...input, request: { ...input.request, expectation } });
    expect(result).toMatchObject({
      status: 'confirmed',
      requirement: expectation,
      defect: { status: 'supported' },
      cause: { status: 'insufficient_evidence' },
    });
  });
  it('различает опровержение наблюдения и соответствие требованию', async () => {
    const input = await fixture();
    for (const observation of ['supported', 'refuted']) {
      const llm = {
        complete: async () => JSON.stringify({ ...approval, observation, outcome: 'complies' }),
      };
      const report = await investigate({
        ...input,
        llm,
        request: { ...input.request, expectation },
      });
      expect(report.status).toBe(observation === 'supported' ? 'intentional' : 'refuted');
      expect(report.defect.status).toBe(
        observation === 'supported' ? 'refuted' : 'insufficient_evidence',
      );
    }
  });
  it('проверяет весь диапазон за превью и не подтверждает дефект по сокращённому коду', async () => {
    const input = await fixture();
    const text = code + ' '.repeat(12000) + '// окончание';
    await writeFile(join(input.root, 'price.ts'), text);
    input.candidate.evidence[0]!.excerpt = code;
    const report = await investigate({
      ...input,
      hashes: { 'price.ts': hash(text) },
      request: { ...input.request, expectation },
    });
    expect(report.evidence[0]!.excerpt).toHaveLength(12000);
    expect(report.status).toBe('inconclusive');
  });
  it('разногласие рецензентов и выдуманный источник исключают подтверждение', async () => {
    const input = await fixture();
    for (const change of [
      { refs: ['E4'] },
      { missing: ['Нужен договор'] },
      { observation: 'refuted' },
      { outcome: 'complies' },
    ]) {
      const llm = {
        complete: async ({ model }: CompleteParams) =>
          JSON.stringify(model === 'analyst' ? approval : { ...approval, ...change }),
      };
      const report = await investigate({
        ...input,
        llm,
        request: { ...input.request, expectation },
      });
      expect(report.status).toBe('inconclusive');
      expect(report.calls).toBeLessThanOrEqual(4);
    }
  });
  it('повторяет оценку с новым материалом, не принимает тест за результат прогона', async () => {
    const input = await fixture();
    const { graph, hashes } = input;
    const text = 'expect(price(1000, 0.25)).toBe(750)';
    const testFile = '// другой тест\n' + text + '\n// конец';
    const caller = 'function run() { return price(1000, 0.25); }';
    await writeFile(join(input.root, 'a.test.ts'), testFile);
    await writeFile(join(input.root, 'call.ts'), caller);
    graph.nodes.push(
      { ...graph.nodes[0]!, id: 'test', kind: 'файл', toLine: 3, test: true, relPath: 'a.test.ts' },
      { ...graph.nodes[0]!, id: 'caller', relPath: 'call.ts' },
    );
    graph.testLinks = [
      {
        productionId: 'discount',
        testId: 'test',
        title: 'test',
        relPath: 'a.test.ts',
        fromLine: 2,
        toLine: 2,
        method: 'call',
        reliability: 'strong',
        confidence: 1,
      },
    ];
    graph.explicit.push({
      from: 'caller',
      to: 'discount',
      kind: 'calls',
      reference: 'price',
      status: 'resolved',
      line: 1,
    });
    const calls: string[] = [];
    const llm = {
      complete: async (p: CompleteParams) => {
        calls.push(p.messages[1]!.content);
        return JSON.stringify({
          ...approval,
          refs: ['E1', 'E2'],
          ...(p.model === 'critic' && calls.length === 2 ? { read: ['N2'] } : {}),
        });
      },
    };
    const report = await investigate({
      ...input,
      llm,
      hashes: { ...hashes, 'a.test.ts': hash(testFile), 'call.ts': hash(caller) },
    });
    expect(report.calls).toBe(3);
    expect(calls[1]).toContain(text);
    expect(calls[1]).not.toContain('другой тест');
    expect(calls[2]).toContain(caller);
    expect(report.status).toBe('inconclusive');
    expect(report.evidence.map((e) => e.role)).toEqual(['observation', 'expectation', 'context']);
  });
  it('для трёх участников расчёта нельзя подтвердить дефект, проверив только функцию деления', async () => {
    const input = await fixture();
    const [original] = input.graph.nodes;
    const first = input.candidate.evidence[0]!;
    for (const id of ['first', 'other']) {
      input.graph.nodes.push({ ...original!, id });
      input.candidate.evidence.push({ ...first, id, nodeId: id });
    }
    const opts = { ...input, request: { ...input.request, expectation } };
    expect((await investigate(opts)).status).toBe('inconclusive');
    const all = async () => JSON.stringify({ ...approval, refs: ['E1', 'E2', 'E3'] });
    expect((await investigate({ ...opts, llm: { complete: all } })).status).toBe('confirmed');
    input.graph.nodes[0]!.incomplete = true;
    expect((await investigate({ ...opts, llm: { complete: all } })).status).toBe('inconclusive');
  });
  it('не повышает ручную гипотезу без проверки, а успех проверки поведения не доказывает баг', async () => {
    const input = await fixture();
    const candidate = manualSignal(input.graph, 'discount')!;
    const opts = {
      ...input,
      candidate,
      request: { generatedAt, id: candidate.id, question: 'Функция делит цену на коэффициент.' },
    };
    const noModel = await investigate({ ...opts, llm: undefined });
    expect(noModel.behavior.status).not.toBe('supported');
    expect(noModel.calls).toBe(0);
    const invented = await investigate({
      ...opts,
      llm: {
        complete: async () => JSON.stringify({ ...approval, quote: 'return cost * discount;' }),
      },
      request: { ...opts.request, expectation },
    });
    expect(invented.status).toBe('inconclusive');
    expect(invented.behavior.status).not.toBe('supported');
    expect(await investigate(opts)).toMatchObject({
      status: 'inconclusive',
      behavior: { statement: opts.request.question, status: 'supported' },
    });
  });
  it('блокирует смену фрагмента или версии исходника до и в процессе проверки', async () => {
    const input = await fixture();
    const item = input.candidate.evidence[0]!;
    for (const change of [
      { fromLine: 0 },
      { toLine: 2 },
      { excerpt: 'несуществующий текст' },
      { fingerprint: 'другая версия' },
    ]) {
      await expect(
        investigate({
          ...input,
          candidate: { ...input.candidate, evidence: [{ ...item, ...change }] },
        }),
      ).rejects.toBeInstanceOf(StaleSignal);
    }
    const llm = {
      complete: async () => {
        await writeFile(join(input.root, 'price.ts'), code.replace('/', '*'));
        return complete();
      },
    };
    await expect(investigate({ ...input, llm })).rejects.toBeInstanceOf(StaleSignal);
    await expect(investigate(input)).rejects.toBeInstanceOf(StaleSignal);
  });
  it('не открывает внешний путь как локальный и прерывается по сигналу отмены', async () => {
    const input = await fixture();
    input.graph.nodes[0]!.external = true;
    expect(await investigate(input)).toMatchObject({
      calls: 0,
      status: 'inconclusive',
      evidence: [{ freshness: 'unknown' }],
    });
    input.graph.nodes[0]!.external = false;
    const abort = new AbortController();
    const llm = {
      complete: async () => {
        abort.abort();
        return complete();
      },
    };
    await expect(investigate({ ...input, llm, signal: abort.signal })).rejects.toMatchObject({
      name: 'AbortError',
    });
  });
});

async function listen(app: express.Express) {
  const server = app.listen(0, '127.0.0.1');
  servers.push(server);
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('Нет порта.');
  return 'http://127.0.0.1:' + address.port;
}

const connectionString = process.env['COGNIDOC_DATABASE_URL'];
it.skipIf(!connectionString)(
  'чат предлагает гипотезы при пустой статике и разделяет историю вселенной, участника и области',
  async () => {
    const schema = 'anomaly_search_' + randomUUID().replaceAll('-', '');
    const pool = new pg.Pool({ connectionString, options: '-c search_path=' + schema });
    const { root, graph, hashes } = await fixture();
    graph.anomalies = [];
    const doc = {
      project: 'demo',
      rootDir: root,
      pages: { 'price.ts': { nodes: [] } },
      generatedAt,
      generation: { nodeGraph: true, structuralOnly: true, fileFingerprints: hashes },
      nodeGraph: graph,
    };
    const prompts: string[] = [];
    const searches: string[] = [];
    const provider = {
      complete: async (p: ChatRequest) => {
        const system = p.messages[0]!.content;
        prompts.push(p.messages.at(-1)!.content);
        const result = system.includes('Выбираешь код')
          ? { paths: ['price.ts'], queries: ['price'] }
          : system.includes('Ты ищешь аномалии')
            ? {
                findings: [
                  {
                    source: 'S1',
                    quote: approval.quote,
                    condition: 'При нулевой скидке',
                    risk: 'деление на ноль',
                    check: 'Задать ноль',
                  },
                ],
              }
            : approval;
        return { text: JSON.stringify(result) };
      },
    };
    const settings = { models: { answer: 'test' }, provider, contextTokens: 32768 };
    const universe = 'demo';
    try {
      vi.stubEnv('COGNIDOC_DATABASE_URL', '');
      vi.stubEnv('RAG_HISTORY_TURNS', '4');
      await pool.query('CREATE SCHEMA ' + schema);
      await migrate(pool);
      const galaxies = [];
      for (const galaxyName of ['cars', 'tools']) {
        const index = {
          config: { projectId: galaxyName },
          pool,
          generation: async () => 'g1',
          documentation: async () => ({ generation: 'g1', content: JSON.stringify(doc) }),
          searcher: {
            search: async () => {
              searches.push(galaxyName);
              return {
                generation: 'g1',
                pages: [],
                fragments:
                  galaxyName === 'cars'
                    ? [{ kind: 'page', path: 'price.ts', score: 1, text: 'Расчёт цены' }]
                    : [],
              };
            },
          },
        };
        const wiki = {
          index: () => index,
          documentation: index.documentation,
          size: () => 1,
        } as unknown as Wiki;
        const url = await listen(
          await createApp(root, settings, {}, { world: false, universe, galaxyName }, wiki),
        );
        galaxies.push({ url, galaxyName });
      }
      const center = await listen(
        await createApp(root, settings, {}, { world: true, universe, galaxies }),
      );
      const local = galaxies[0]!.url;
      const url = '/api/anomalies/chat';
      const submit = (host: string, revision: number, question: string, galaxyName?: string) =>
        fetch(host + url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ question, revision, galaxyName }),
        });
      const ask = async (host: string, revision: number, question: string, galaxyName?: string) => {
        const response = await submit(host, revision, question, galaxyName);
        const raw = await response.text();
        expect(response.status).toBe(200);
        expect(raw).toContain('"type":"stage"');
        const done = JSON.parse(
          raw
            .split('\n')
            .filter((l) => l.startsWith('data: '))
            .at(-1)!
            .slice(6),
        );
        expect(done.type, raw).toBe('done');
        return done;
      };
      const first = await ask(local, 0, 'Проверь цену');
      const found = first.turns[0].results[0];
      expect(found).toMatchObject({
        audit: {
          steps: [
            { stage: 'route', calls: 1 },
            { stage: 'inspect', calls: 1, checks: [{ status: 'hypothesis' }] },
          ],
        },
        signals: [
          { kind: 'manual', id: 'node:discount', evidence: [{ relPath: 'price.ts', fromLine: 1 }] },
        ],
      });
      expect(found.galaxyName).toBeUndefined();
      expect(first.turns[0].calls).toBe(2);
      expect(await (await fetch(local + url)).json()).toMatchObject({
        turns: [{ results: [{ audit: found.audit }] }],
      });
      expect(first.turns[0].tokenCeiling).toBeGreaterThan(0);
      expect((await submit(local, 0, 'поздний вопрос')).status).toBe(409);
      expect(prompts).toHaveLength(2);
      const second = await ask(local, first.revision, 'А что с нулём?');
      expect(prompts[2]).toContain('деление на ноль');
      expect(second.turns).toHaveLength(2);
      expect(await (await fetch(center + url)).json()).toEqual({ revision: 0, turns: [] });
      searches.length = 0;
      const world = await ask(center, 0, 'Проверь расчёт цены');
      expect(searches.sort()).toEqual(['cars', 'tools']);
      expect(world.turns[0].results).toMatchObject([
        {
          galaxyName: 'cars',
          signals: [{ id: 'node:discount' }],
          audit: { steps: [{ stage: 'route' }, { stage: 'inspect' }] },
        },
        { galaxyName: 'tools', partial: true },
      ]);
      expect(await (await fetch(center + url + '?galaxyName=cars')).json()).toEqual({
        revision: 0,
        turns: [],
      });
      const scoped = await ask(center, 0, 'Только эта галактика', 'cars');
      expect(scoped.turns[0].results).toMatchObject([
        { galaxyName: 'cars', signals: [{ id: 'node:discount' }] },
      ]);
      expect((await submit(center, 0, 'цена', 'unknown')).status).toBe(400);
      expect((await fetch(local + url + '?revision=0', { method: 'DELETE' })).status).toBe(409);
      expect(
        await (
          await fetch(local + url + '?revision=' + second.revision, { method: 'DELETE' })
        ).json(),
      ).toMatchObject({ turns: [] });
      expect(await (await fetch(center + url)).json()).toMatchObject({
        revision: world.revision,
        turns: world.turns,
      });
      expect(await (await fetch(local + '/api/chats')).json()).toMatchObject({ items: [] });
    } finally {
      vi.unstubAllEnvs();
      await pool.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
      await pool.end();
    }
  },
  45000,
);

it.skipIf(!connectionString)(
  'HTTP и PostgreSQL сохраняют последний разбор только для своего снимка и галактики',
  async () => {
    const schema = 'anomalies_' + randomUUID().replaceAll('-', '');
    const pool = new pg.Pool({ connectionString, options: '-c search_path=' + schema });
    const input = await fixture();
    try {
      await pool.query('CREATE SCHEMA ' + schema);
      await migrate(pool);
      const { root, graph, hashes, request } = input;
      const doc = {
        project: 'demo',
        rootDir: root,
        pages: { 'price.ts': { nodes: [] } },
        generatedAt,
        generation: { nodeGraph: true, fileFingerprints: hashes },
        nodeGraph: graph,
      };
      const settings = {
        models: { answer: 'test' },
        provider: { complete: async () => ({ text: await complete() }) },
        contextTokens: 32768,
      };
      const universe = 'demo';
      const galaxies = [];
      for (const galaxyName of ['cars', 'tools']) {
        const index = {
          config: { projectId: galaxyName },
          pool,
          generation: async () => 'g1',
          documentation: async () => ({ generation: 'g1', content: JSON.stringify(doc) }),
        };
        const wiki = {
          index: () => index,
          documentation: index.documentation,
          size: () => 1,
        } as unknown as Wiki;
        const url = await listen(
          await createApp(root, settings, {}, { world: false, universe, galaxyName }, wiki),
        );
        galaxies.push({ url, galaxyName });
      }
      const url = await listen(
        await createApp(root, settings, {}, { world: true, universe, galaxies }),
      );
      const base = url + '/api/anomalies';
      const get = async (suffix: string) => (await fetch(base + '?galaxyName=' + suffix)).json();
      const post = (body: object) =>
        fetch(base + '/investigate', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ galaxyName: 'cars', ...body }),
        });
      expect(await get('cars')).toMatchObject({
        collected: true,
        signals: [{ id: request.id }],
        reports: [],
      });
      expect((await post({ ...request, generatedAt: 'old' })).status).toBe(409);
      expect(await (await post(request)).json()).toMatchObject({ status: 'inconclusive' });
      const confirmed = (await (await post({ ...request, expectation })).json()) as {
        tokenCeiling: number;
      };
      expect(confirmed).toMatchObject({ status: 'confirmed', calls: 2 });
      expect(confirmed.tokenCeiling).toBeGreaterThan(0);
      expect(await get('cars')).toMatchObject({ reports: [confirmed] });
      expect(await get('tools')).toMatchObject({ reports: [] });
      expect(await get('cars&nodeId=discount')).toMatchObject({
        signals: [{ id: 'node:discount' }],
        reports: [],
      });
      expect((await post({ ...request, id: 'node:discount' })).status).toBe(400);
      expect(
        await (
          await post({ ...request, id: 'node:discount', question: 'Цена делится на коэффициент' })
        ).json(),
      ).toMatchObject({ status: 'inconclusive' });
      expect(await get('cars&nodeId=discount')).toMatchObject({
        reports: [{ id: 'node:discount' }],
      });
      doc.project = 'updated';
      expect(await get('cars')).toMatchObject({ reports: [] });
      await writeFile(join(root, 'price.ts'), 'changed');
      expect((await post(request)).status).toBe(409);
    } finally {
      await pool.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
      await pool.end();
    }
  },
  30000,
);
