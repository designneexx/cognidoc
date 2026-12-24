import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CustomLlmRequest, DeepNodeEvent, DeepNodePlan } from '@cognidoc/contracts';
import { createInMemoryOutputSink, generate } from '@cognidoc/core';
import express from 'express';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseDocumentation } from '../corpus/load';
import type { DocIndex } from '../index-store';
import {
  activeRevision,
  readActiveDocumentation,
  writeDocumentation,
} from '../index-store/documentation';
import { migrate } from '../index-store/migrate';
import { createNodeDocuments, type NodeEvent } from '../research/nodeDocument';
import { registerNodeRoutes } from '../research/nodeRoutes';

// Считываем только явно переданное тестам подключение до загрузки dotenv ядром.
const connectionString = vi.hoisted(() => process.env['COGNIDOC_DATABASE_URL']);
const source = [
  'export function cost(){ return 12; }',
  'export function tax(){ return 15; }',
  'export function checkout(){ return cost() + tax(); }',
].join('\n');
const roles = ['epistemologist', 'resolver', 'synthesist', 'critic', 'methodologist', 'writer'];

describe.skipIf(!connectionString)('HTTP-исследование узла с PostgreSQL', () => {
  const schema = 'test_document_' + randomUUID().replaceAll('-', '');
  let admin: pg.Pool;
  let pool: pg.Pool;
  let root: string;
  let index: DocIndex;
  let server: Server;
  let url: string;
  let cost: string;
  let tax: string;
  let checkout: string;
  let generatedAt: string;
  let generation: string;
  let snapshot: string;
  const documentation = vi.fn(() => readActiveDocumentation(pool, 'test'));
  let blocked: Promise<void> | undefined;
  let shortDrafts = 0;
  let localOnly = false;
  let release: () => void;
  const complete = vi.fn(async ({ role, text }: CustomLlmRequest) => {
    if (role === 'epistemologist') await blocked;
    if (text.includes('Глава «')) {
      if (role === 'critic') return { text: JSON.stringify({ approved: [1], feedback: '' }) };
      if (role === 'writer' && !localOnly)
        return {
          text:
            text.match(/Глава «([^»]+)»/)?.[1] +
            ' — checkout складывает стоимость с налогом. [N0:3] [N1:1]',
        };
    }
    if (role === 'writer' && shortDrafts > 0) {
      shortDrafts--;
      return { text: 'Только черновик.' };
    }
    if (role === 'critic')
      return {
        text: JSON.stringify({
          supported: [{ statement: 'Возвращает число.', excerpt: 'return' }],
          uncertain: [],
          rejected: [],
        }),
      };
    const name = text.includes('Узел tax ') ? 'tax' : 'cost';
    return {
      text:
        role === 'writer'
          ? '# ' + name + '\n\n## Назначение\nВычисляет значение.\n\n## Сценарий\nВозвращает число.'
          : 'Значение передано вызывающей стороне.',
    };
  });
  beforeAll(async () => {
    admin = new pg.Pool({ connectionString });
    await admin.query(`CREATE SCHEMA ${schema}`);
    pool = new pg.Pool({ connectionString, options: '-c search_path=' + schema });
    await migrate(pool);
    root = await mkdtemp(join(tmpdir(), 'node-document-'));
    await writeFile(join(root, 'prices.ts'), source);
    const output = createInMemoryOutputSink();
    // Реальные стабильные адреса берём из локальной инвентаризации двух объявлений.
    await generate({
      targetDir: root,
      help: false,
      overrides: { nodeGraph: true, dryRun: true, mode: 'fast' },
      settings: { models: { fast: 'test' } },
      ports: { output },
    });
    const doc = parseDocumentation(output.documentation!.content);
    doc.generation!.dryRun = false;
    generatedAt = doc.generatedAt!;
    cost = doc.nodeGraph!.nodes.find((n) => n.name === 'cost')!.id;
    tax = doc.nodeGraph!.nodes.find((n) => n.name === 'tax')!.id;
    checkout = doc.nodeGraph!.nodes.find((n) => n.name === 'checkout')!.id;
    snapshot = JSON.stringify(doc);
    index = {
      pool,
      config: { projectId: 'test' },
      documentation,
      documentationRevision: () => activeRevision(pool, 'test'),
    } as unknown as DocIndex;
    const app = express();
    app.use(express.json());
    registerNodeRoutes(
      app,
      createNodeDocuments(index, root, {
        contextTokens: 32768,
        maxRetries: 3,
        responseFormat: 'json',
        models: { fast: 'test' },
        customLlm: { complete, nodeResearchKey: 'test.v1' },
      }),
    );
    server = await new Promise<Server>((resolve) => {
      const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Нет адреса HTTP');
    url = `http://127.0.0.1:${address.port}/api/node-research`;
  }, 30000);

  async function publish(id: string, content = snapshot) {
    await writeDocumentation(pool, { projectId: 'test', generation: id, generatedAt, content });
    await pool.query(
      `INSERT INTO cognidoc_index_state (project_id,active_generation,embed_model,dimensions)
       VALUES ('test',$1,'cognidoc-lexical-v1',0)
       ON CONFLICT (project_id) DO UPDATE SET active_generation=EXCLUDED.active_generation`,
      [id],
    );
  }

  beforeEach(async () => {
    complete.mockClear();
    documentation.mockClear();
    await writeFile(join(root, 'prices.ts'), source);
    generation = randomUUID();
    await publish(generation);
    blocked = undefined;
    shortDrafts = 0;
    localOnly = false;
  });
  afterEach(() => {
    release?.();
  });
  afterAll(async () => {
    server?.closeAllConnections();
    server?.close();
    await pool?.end();
    if (root) await rm(root, { recursive: true, force: true });
    try {
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    } finally {
      await admin.end();
    }
  });

  function pause() {
    blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
  }

  function post(body: unknown, suffix = '') {
    return fetch(url + suffix, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }
  async function start(nodeId = cost, version = generatedAt) {
    return collect<NodeEvent>(await post({ nodeId, generatedAt: version }));
  }
  function collect<T extends NodeEvent | DeepNodeEvent>(response: Response) {
    expect(response.headers.get('Content-Type')).toContain('text/event-stream');
    const reader = response.body!.getReader();
    const events: T[] = [];
    const done = (async () => {
      const decoder = new TextDecoder();
      let buffer = '';
      for (;;) {
        const part = await reader.read();
        if (part.done) return events;
        buffer += decoder.decode(part.value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop()!;
        for (const line of lines)
          if (line.startsWith('data: ')) events.push(JSON.parse(line.slice(6)));
      }
    })();
    const started = (stage = 'epistemologist') =>
      vi.waitFor(
        () => expect(events).toContainEqual(expect.objectContaining({ type: 'stage', stage })),
        { timeout: 4000 },
      );
    return { reader, done, started };
  }
  async function read(nodeId = cost, version = generatedAt) {
    return (await start(nodeId, version)).done;
  }

  async function plan(): Promise<DeepNodePlan> {
    const response = await post({ nodeId: checkout, generatedAt }, '/deep/plan');
    const data = await response.json();
    expect(response.status, JSON.stringify(data)).toBe(200);
    return data as DeepNodePlan;
  }
  async function deep(
    version: string,
    selected: string[] = [cost, tax],
    runId: string = randomUUID(),
  ) {
    const response = await post(
      { nodeId: checkout, generatedAt, version, selected, runId },
      '/deep',
    );
    return { ...collect<DeepNodeEvent>(response), runId };
  }
  async function stop(runId: string) {
    const response = await post({ runId }, '/deep/stop');
    return response.json();
  }
  async function readDeep(version: string, selected?: string[], runId?: string) {
    const run = await deep(version, selected, runId);
    return (await run.done).at(-1);
  }
  async function blockedAuthor() {
    await vi.waitFor(() => expect(complete.mock.calls.at(-1)?.[0].role).toBe('epistemologist'), {
      timeout: 4000,
    });
    return complete.mock.calls.at(-1)![0].signal;
  }

  it('собирает план по публикации без авторов и проверяет версию и выбор заново', async () => {
    const preview = await plan();
    expect(preview.root.id).toBe(checkout);
    expect(preview.nodes.map((node) => node.id).sort()).toEqual([cost, tax].sort());
    expect((await post({ nodeId: checkout, generatedAt: 'old' }, '/deep/plan')).ok).toBe(false);
    expect((await post({ runId: 'bad' }, '/deep/stop')).status).toBe(400);
    expect((await post({ selected: ['file.ts'] }, '/deep')).status).toBe(400);
    for (const invalid of [['missing'], [checkout], [cost, cost]]) {
      expect(await readDeep(preview.version, invalid)).toMatchObject({
        type: 'error',
      });
    }
    await publish(
      generation,
      JSON.stringify({ ...parseDocumentation(snapshot), purpose: 'изменение' }),
    );
    expect(await readDeep(preview.version)).toMatchObject({
      type: 'error',
      message: expect.stringContaining('устарел'),
    });
    expect(complete).not.toHaveBeenCalled();
  });

  it('разделяет кэш обычной статьи и разных выборок, порядок флажков на версию не влияет', async () => {
    const { version } = await plan();
    expect((await read(checkout)).at(-1)).toMatchObject({ type: 'done' });
    complete.mockClear();
    const run = await deep(version);
    const events = await run.done;
    expect(events.at(-2)).toMatchObject({ type: 'stage', stage: 'saving' });
    expect(events.at(-1)).toMatchObject({ type: 'done', nodeId: checkout, cached: false });
    const result = events.at(-1);
    expect(result?.type === 'done' && result.tokens > 0).toBe(true);
    expect(await stop(run.runId)).toEqual({ stopped: false });
    complete.mockClear();
    expect(await readDeep(version, [tax, cost])).toMatchObject({
      ...result,
      cached: true,
      tokens: 0,
    });
    expect((await read(checkout)).at(-1)).toMatchObject({ cached: true });
    expect(complete).not.toHaveBeenCalled();
    expect(await readDeep(version, [cost])).toMatchObject({ cached: false });
    expect(complete.mock.calls[0]![0].text).toContain('return 12');
    expect(complete.mock.calls[0]![0].text).not.toContain('return 15');
  });

  it('останавливает транспорт, выдаёт собранное и оставляет частичную статью вне кэша', async () => {
    pause();
    const { version } = await plan();
    const run = await deep(version);
    const signal = await blockedAuthor();
    expect(signal?.aborted).toBe(false);
    expect(await stop(run.runId)).toEqual({ stopped: true });
    const result = (await run.done).at(-1);
    expect(signal?.aborted).toBe(true);
    expect(result).toMatchObject({ type: 'stopped', nodeId: checkout, cached: false });
    expect(
      result?.type === 'stopped' &&
        result.tokens > 0 &&
        result.markdown.includes('Значение передано'),
    ).toBe(true);
    const { rows } = await pool.query(
      'SELECT state, markdown FROM cognidoc_node_research WHERE node_id=$1 ORDER BY updated_at DESC LIMIT 1',
      [checkout],
    );
    expect(rows).toEqual([{ state: 'failed', markdown: null }]);
    release();
    expect(await readDeep(version)).toMatchObject({
      type: 'done',
      cached: false,
    });
  });

  it('не кэширует локальный портрет как системный разбор даже при валидной разметке', async () => {
    const { version } = await plan();
    localOnly = true;
    const partial = await readDeep(version);
    expect(partial).toMatchObject({
      type: 'partial',
      cached: false,
      markdown: expect.stringContaining('Карта покрытия'),
    });
    expect(JSON.stringify(partial)).not.toContain('## Назначение');
    localOnly = false;
    expect(await readDeep(version)).toMatchObject({ type: 'done', cached: false });
  });

  it('обрабатывает остановку до первого события и исключает повторное использование runId', async () => {
    const { version } = await plan();
    const id = randomUUID();
    expect(await stop(id)).toEqual({ stopped: true });
    expect(await readDeep(version, [], id)).toMatchObject({
      type: 'stopped',
      tokens: 0,
      markdown: '',
    });
    expect(await readDeep(version, [], id)).toMatchObject({ type: 'error' });
    expect(complete).not.toHaveBeenCalled();
  });

  it('отмена ожидания одинаковой выборки не останавливает владельца и не запускает новых авторов', async () => {
    pause();
    const { version } = await plan();
    const owner = await deep(version);
    const signal = await blockedAuthor();
    expect(await readDeep(version, [], owner.runId)).toMatchObject({ type: 'error' });
    const calls = complete.mock.calls.length;
    const waiting = await deep(version);
    await waiting.started('waiting');
    expect(await stop(waiting.runId)).toEqual({ stopped: true });
    expect((await waiting.done).at(-1)).toMatchObject({ type: 'stopped', tokens: 0 });
    expect(complete).toHaveBeenCalledTimes(calls);
    expect(signal?.aborted).toBe(false);
    release();
    expect((await owner.done).at(-1)).toMatchObject({ type: 'done' });
  });

  it('закрытие SSE прерывает глубокий разбор на сервере', async () => {
    pause();
    const { version } = await plan();
    const run = await deep(version);
    const signal = await blockedAuthor();
    await run.reader.cancel();
    await run.done;
    await vi.waitFor(() => expect(signal?.aborted).toBe(true));
  });

  it('при изменении выбранного кода во время глубокого разбора отклоняет результат', async () => {
    pause();
    const { version } = await plan();
    const run = await deep(version);
    await blockedAuthor();
    await writeFile(join(root, 'prices.ts'), source.replace('15', '16'));
    release();
    expect((await run.done).at(-1)).toMatchObject({ type: 'error' });
    await writeFile(join(root, 'prices.ts'), source);
    expect(await readDeep(version)).toMatchObject({
      type: 'done',
      cached: false,
    });
  });

  it('передаёт ход работы шести авторов и повторно выдаёт тот же документ без авторов', async () => {
    const events = await read();
    const steps = events.filter((e) => e.type === 'stage');
    expect(steps.map((e) => e.stage)).toEqual(['start', 'sources', 'context', ...roles, 'saving']);
    expect(steps.map((e) => e.step)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    const result = events.at(-1);
    expect(result).toMatchObject({
      type: 'done',
      nodeId: cost,
      cached: false,
      markdown: expect.stringContaining('## Сценарий'),
    });
    const cached = await read();
    expect(cached.at(-1)).toEqual({ ...result, cached: true });
    expect(documentation).toHaveBeenCalledTimes(1);
    expect(complete.mock.calls.map(([r]) => r.role)).toEqual(roles);
  });

  it('показывает исправление статьи на шаге писателя и сохраняет только полную версию с сигнатурой', async () => {
    shortDrafts = 1;
    const events = await read();
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'stage',
        step: 9,
        stage: 'writer',
        note: expect.stringContaining('2 из 3'),
      }),
    );
    expect(events.at(-1)).toMatchObject({
      type: 'done',
      cached: false,
      markdown: expect.stringContaining('export function cost()'),
    });
    const cached = (await read()).at(-1);
    expect(cached).toMatchObject({
      type: 'done',
      cached: true,
      markdown: expect.stringContaining('## Сценарий'),
    });
    expect(JSON.stringify(cached)).not.toContain('Только черновик');
    expect(complete.mock.calls.map(([r]) => r.role)).toEqual([...roles, 'writer']);
  });

  it('не выдаёт исчерпавшую повторы статью за готовую', async () => {
    shortDrafts = 3;
    expect((await read()).at(-1)).toMatchObject({
      type: 'error',
      message: expect.stringContaining('Попыток — 3'),
    });
    expect(complete).toHaveBeenCalledTimes(8);
    expect((await read()).at(-1)).toMatchObject({ type: 'done', cached: false });
  });

  it('читает статью после перезапуска и различает версии пользовательского транспорта', async () => {
    await read();
    for (const nodeResearchKey of ['test.v1', 'test.v2']) {
      const reopened = createNodeDocuments(index, root, {
        contextTokens: 32768,
        maxRetries: 3,
        responseFormat: 'json',
        models: { fast: 'test' },
        customLlm: { complete, nodeResearchKey },
      });
      const events: NodeEvent[] = [];
      await reopened({ nodeId: cost, generatedAt }, (event) => events.push(event));
      expect(events.at(-1)).toMatchObject({ type: 'done', cached: nodeResearchKey === 'test.v1' });
    }
    expect(complete).toHaveBeenCalledTimes(12);
  });

  it('при обрыве и двух повторных соединениях возвращает пройденные этапы одной попытки', async () => {
    pause();
    const initial = await start();
    await initial.started();
    await initial.reader.cancel();
    await initial.done;
    const [one, two] = await Promise.all([start(), start()]);
    await Promise.all([one.started(), two.started()]);
    release();
    const events = await one.done;
    expect(await two.done).toEqual(events);
    expect(events.at(-1)).toMatchObject({ type: 'done', nodeId: cost });
    expect(complete).toHaveBeenCalledTimes(6);
  });

  it('не объединяет параллельные обращения к разным узлам одного файла', async () => {
    pause();
    const [one, two] = await Promise.all([start(cost), start(tax)]);
    await Promise.all([one.started(), two.started()]);
    release();
    expect((await one.done).at(-1)).toMatchObject({
      type: 'done',
      nodeId: cost,
      markdown: expect.stringContaining('# cost'),
    });
    expect((await two.done).at(-1)).toMatchObject({
      type: 'done',
      nodeId: tax,
      markdown: expect.stringContaining('# tax'),
    });
    expect(complete).toHaveBeenCalledTimes(12);
  });

  it('отказывает при неверном запросе, неизвестном узле и старом графе', async () => {
    expect((await post({ nodeId: cost })).status).toBe(400);
    expect((await read(cost, 'old')).at(-1)).toMatchObject({ type: 'error' });
    expect((await read('missing')).at(-1)).toMatchObject({ type: 'error' });
    expect(complete).not.toHaveBeenCalled();
  });

  it('возвращает ошибку вместо неполного результата и допускает повтор', async () => {
    complete.mockRejectedValueOnce(new Error('https://internal.local/service?api_key=secret'));
    const events = await read();
    expect(events.at(-1)).toMatchObject({ type: 'error' });
    expect(JSON.stringify(events)).not.toContain('secret');
    expect((await read()).at(-1)).toMatchObject({ type: 'done', cached: false });
  });

  it('сверяет ключ при изменении кода и перезаписи графа с прежней меткой', async () => {
    expect((await read()).at(-1)).toMatchObject({ type: 'done' });
    await writeFile(join(root, 'prices.ts'), source.replace('12', '27'));
    expect((await read()).at(-1)).toMatchObject({ type: 'done', cached: false });
    expect(complete.mock.calls.at(-1)![0].text).toContain('return 27');
    const updated = parseDocumentation(snapshot);
    updated.nodeGraph!.limitations.push('Изменились входные данные.');
    await publish(generation, JSON.stringify(updated));
    expect((await read()).at(-1)).toMatchObject({ type: 'done', cached: false });
    expect(complete).toHaveBeenCalledTimes(18);
  });

  it.each(['код', 'поколение', 'граф с тем же поколением'])(
    'отклоняет результат, если во время анализа изменились данные (%s)',
    async (kind) => {
      pause();
      const pending = await start();
      await pending.started();
      if (kind === 'код') await writeFile(join(root, 'prices.ts'), source.replace('12', '99'));
      else if (kind === 'поколение') await publish(randomUUID());
      else
        await publish(
          generation,
          JSON.stringify({ ...parseDocumentation(snapshot), purpose: 'Другая версия' }),
        );
      release();
      expect((await pending.done).at(-1)).toMatchObject({ type: 'error' });
      await publish(generation);
      await writeFile(join(root, 'prices.ts'), source);
      expect((await read()).at(-1)).toMatchObject({ type: 'done', cached: false });
    },
  );
});
