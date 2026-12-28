import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertPlanTarget, loadInstructions, workspaceRootId } from '@cognidoc/apply';
import type { WorldMember } from '@cognidoc/contracts';
import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { pagesOfHits } from '../index-store/retriever';
import { createApp } from '../server';
import type { Wiki } from '../wiki';
import { chatEvidence, searchResults, type WorldResult } from '../world/search';
import { sourceResponse } from '../world/sourceChecks';

const servers: Server[] = [];
const roots: string[] = [];
async function listen(app: express.Express) {
  const server = app.listen(0, '127.0.0.1');
  servers.push(server);
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Нет порта');
  return 'http://127.0.0.1:' + address.port;
}
afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
          server.closeAllConnections();
        }),
    ),
  );
  await Promise.all(roots.splice(0).map((path) => rm(path, { force: true, recursive: true })));
});

const universe = 'Дорога';
const path = 'index.ts';
async function member(galaxyName: string, standalone = false) {
  const root = await mkdtemp(join(tmpdir(), 'cognidoc-member-'));
  roots.push(root);
  await writeFile(join(root, path), galaxyName);
  const projectId = 'db-' + galaxyName;
  const docs = {
    generation: 'gen-' + galaxyName,
    content: JSON.stringify({
      project: galaxyName,
      purpose: 'Сервис ' + galaxyName,
      rootDir: root,
      pages: { [path]: { relPath: path, nodes: [] } },
    }),
  };
  const fragment = {
    path,
    kind: 'page' as const,
    projectId,
    text: galaxyName + ' evidence',
    nodeId: 'sameId',
    name: galaxyName,
    score: galaxyName === 'rail' ? 0.1 : 300,
    fromLine: 3,
    toLine: 4,
  };
  const search = vi.fn(async () => ({
    generation: docs.generation,
    fragments: [fragment, fragment],
  }));
  const index = {
    config: { projectId },
    generation: async () => docs.generation,
    documentation: async () => docs,
    searcher: { search, invalidate: vi.fn() },
  };
  const plan = vi.fn(async (_task: string, _emit: unknown, options: { worldContext?: string }) => ({
    instructions: {
      version: 1,
      summary: galaxyName,
      steps: [{ order: 1, file: path, title: 'Название', action: 'Обновить' }],
      operations: [{ op: 'write', path, content: 'updated ' + galaxyName, reason: 'test' }],
    },
    report: options.worldContext ?? '',
    sources: [{ path, sha256: null }],
    diffs: [],
    files: [],
    missing: [],
  }));
  const reload = vi.fn(async () => 1);
  const wiki = {
    reload,
    index: () => index,
    plan,
    size: () => 1,
    documentation: index.documentation,
  } as unknown as Wiki;
  const app = await createApp(
    root,
    {},
    undefined,
    standalone ? { world: false } : { world: false, galaxyName, universe },
    wiki,
  );
  const url = await listen(app);
  return { root, entry: { galaxyName, url }, url, plan, search, docs, fragment, reload };
}
async function world(
  members: WorldMember[],
  timeout = 3000,
  route?: (prompt: string) => string | Promise<string>,
) {
  const app = await createApp(
    '.',
    {
      models: { answer: 'test' },
      provider: {
        complete: async (request) => {
          const prompt = request.messages.at(-1)!.content;
          return { text: route ? await route(prompt) : prompt };
        },
      },
      requestTimeoutMs: timeout,
      contextTokens: 32768,
    },
    { concurrency: 2 },
    { world: true, universe, galaxies: members },
  );
  return listen(app);
}
function post(url: string, body: object) {
  return fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}
async function events(url: string, body: object) {
  const response = await post(url, body);
  expect(response.status).toBe(200);
  return (await response.text())
    .split('\n')
    .filter((line) => line.startsWith('data: '))
    .map((line) => JSON.parse(line.slice(6)));
}
describe('Мировая вселенная через HTTP', () => {
  it('распределяет первые места между разными файлами, не теряя остальные диапазоны', () => {
    const base = {
      kind: 'page' as const,
      title: 'cli',
      projectId: 'id',
      generation: '1',
      score: 1,
      localScore: 1,
      galaxyName: 'a',
      path: 'cli.ts',
    };
    const hits = [
      ...Array.from({ length: 10 }, (_, i) => ({ ...base, text: String(i) })),
      { ...base, path: 'README.md', text: 'readme' },
      { ...base, galaxyName: 'b', text: 'other' },
    ];
    expect(chatEvidence(hits, 3).map((h) => h.text)).toEqual(['0', 'other', 'readme']);
    expect(chatEvidence(hits, 20)).toHaveLength(12);
  });
  it('продолжает по строкам в нужной галактике и только с действующим билетом поиска', async () => {
    const a = await member('bus');
    const b = await member('rail');
    for (const galaxy of [a, b]) {
      const code = Array.from(
        { length: 1200 },
        (_, i) => '// ' + galaxy.entry.galaxyName + ' строка ' + (i + 1),
      ).join('\n');
      await writeFile(join(galaxy.root, path), code);
      await writeFile(join(galaxy.root, 'outside.ts'), 'Скрытый текст');
      galaxy.docs.content = JSON.stringify({
        ...JSON.parse(galaxy.docs.content),
        generation: {
          mode: 'full',
          fileFingerprints: { [path]: createHash('sha256').update(code).digest('hex') },
        },
      });
    }
    const prompts: string[] = [];
    const url = await world([a.entry, b.entry], 3000, (prompt) => {
      prompts.push(prompt);
      return 'Уточнение готово';
    });
    const stream = await events(url + '/api/chat', {
      question: 'Продолжай исследование bus',
      scope: 'all',
      continuationRead: [
        { path: 'rail:index.ts', fromLine: 777, toLine: 778 },
        { path: 'bus:outside.ts' },
        { path: 'index.ts', fromLine: 19, toLine: 20 },
        { path: 'rail:index.ts', fromLine: 1199 },
      ],
    });
    expect(prompts[0]).toContain('777: // rail строка 777\n778: // rail строка 778');
    expect(prompts[0]).not.toContain('rail строка 779');
    expect(prompts[0]).toContain('1200: // rail строка 1200');
    expect(prompts[0]).not.toContain('bus строка');
    expect(prompts[0]).not.toContain('Скрытый текст');
    expect(stream.at(-1)).toMatchObject({
      partial: true,
      verification: {
        details: {
          limits: [expect.stringContaining('2 из 4')],
        },
      },
    });
    expect(stream.find((event) => event.type === 'world').hits[0].galaxyName).toBe('rail');
    expect(JSON.stringify(stream)).not.toContain('sourceTicket');
    expect(a.search).toHaveBeenCalledOnce();
    expect(b.search).toHaveBeenCalledOnce();
    expect(stream.at(-1).usage.sourceChecks).toHaveLength(2);
  });
  it('сверяет выбранные файлы, обновляет README и добирает новую инструкцию без второго поиска', async () => {
    const a = await member('docs');
    a.fragment.path = 'README.md';
    a.docs.content = JSON.stringify({
      project: 'docs',
      rootDir: a.root,
      generatedAt: '2020-01-01T00:00:00Z',
      pages: { 'README.md': { relPath: 'README.md', nodes: [] } },
    });
    await writeFile(
      join(a.root, 'README.md'),
      'Новая [инструкция](INSTALL.md) и [ссылка](../other.md)',
    );
    await writeFile(join(a.root, 'INSTALL.md'), 'npm run pack:standalone');
    const stream = await events((await world([a.entry])) + '/api/chat', {
      question: 'Установка',
      scope: 'all',
    });
    const answer = stream.filter((e) => e.type === 'answer-done').at(-1).text;
    expect(answer).toContain('npm run pack:standalone');
    expect(answer).not.toContain('docs evidence');
    const usage = stream.at(-1).usage;
    expect(usage).toMatchObject({
      calls: 1,
      elapsedMs: expect.any(Number),
      tokenCeiling: expect.any(Number),
    });
    expect(usage.tokenCeiling).toBeGreaterThan(8192);
    expect(usage.sourceChecks).toHaveLength(2);
    expect(usage.sourceChecks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          galaxyName: 'docs',
          path: 'README.md',
          status: 'stale',
          reread: true,
          modifiedAt: expect.any(String),
          readAt: expect.any(String),
        }),
        expect.objectContaining({ galaxyName: 'docs', path: 'INSTALL.md', status: 'new' }),
      ]),
    );
    expect(a.search).toHaveBeenCalledOnce();
  });
  it.each([false, true])(
    'подставляет исходник для актуальной структурной карточки fast (structuralOnly %s)',
    async (structuralOnly) => {
      const a = await member('docs');
      const content = 'export function price() { return 734; }';
      await writeFile(join(a.root, path), content);
      a.docs.content = JSON.stringify({
        ...JSON.parse(a.docs.content),
        generation: {
          nodeGraph: true,
          mode: 'fast',
          ...(structuralOnly && { structuralOnly }),
          fileFingerprints: { [path]: createHash('sha256').update(content).digest('hex') },
        },
      });
      const stream = await events((await world([a.entry])) + '/api/chat', {
        question: 'Что возвращает price?',
        scope: 'all',
      });
      const text = stream.filter((e) => e.type === 'answer-done').at(-1).text;
      expect(text.includes('return 734')).toBe(structuralOnly);
      expect(text.includes('docs evidence')).toBe(!structuralOnly);
      expect(stream.at(-1).usage.sourceChecks[0]).toMatchObject({ path, status: 'current' });
      expect(a.search).toHaveBeenCalledOnce();
    },
  );
  it.each([false, true])(
    'перечитывает изменённый в процессе файл, ограничивает повтор (постоянные изменения %s)',
    async (always) => {
      const a = await member('train');
      a.docs.content = JSON.stringify({
        ...JSON.parse(a.docs.content),
        generatedAt: '2022-07-11T00:00:00Z',
      });
      const prompts: string[] = [];
      const url = await world([a.entry], 3000, async (prompt) => {
        prompts.push(prompt);
        if (always || prompts.length === 1)
          await writeFile(join(a.root, path), 'CURRENT_VERSION_' + prompts.length);
        return 'draft ' + prompts.length;
      });
      const stream = await events(url + '/api/chat', { scope: 'all', question: 'Текущий файл?' });
      expect(prompts).toHaveLength(2);
      expect(prompts[1]).toContain('CURRENT_VERSION_1');
      expect(stream.filter((e) => e.type === 'answer-reset')).toHaveLength(always ? 2 : 1);
      expect(stream.filter((e) => e.type === 'answer-done')).toHaveLength(1);
      expect(stream.at(-1).usage.sourceChecks[0]).toMatchObject({
        path,
        galaxyName: 'train',
        changedDuring: true,
        reread: true,
      });
      expect(stream.at(-1).usage.calls).toBe(2);
      expect(a.search).toHaveBeenCalledOnce();
      if (always) {
        expect(stream.at(-1)).toMatchObject({
          partial: true,
          sources: [],
          usage: { unstable: true },
        });
        expect(stream.filter((e) => e.type === 'answer-done').at(-1).text).not.toContain('draft');
      } else expect(stream.filter((e) => e.type === 'answer-done').at(-1).text).toBe('draft 2');
    },
  );
  it('не читает произвольный путь по билету поиска и проверяет поколение', async () => {
    const a = await member('train');
    const search = searchResults.parse(
      await (
        await post(a.url + '/api/world/search', {
          universe,
          galaxyName: 'train',
          query: 'файл',
          chat: true,
        })
      ).json(),
    );
    const body = {
      query: 'файл',
      ticket: search.sourceTicket,
      target: search.target,
      generation: search.generation,
      paths: ['other.ts'],
    };
    await writeFile(join(a.root, 'other.ts'), 'not in search');
    expect((await post(a.url + '/api/world/sources', body)).status).toBe(409);
    a.docs.generation = 'other';
    expect((await post(a.url + '/api/world/sources', { ...body, paths: [path] })).status).toBe(409);
  });

  it('передаёт Критику только выбранные исходники и различает одинаковые пути двух галактик', async () => {
    const a = await member('bus');
    const b = await member('rail');
    const line = (name: string) => 'export const route = "' + name + '";';
    for (const service of [a, b]) {
      const code = '// module\n\n' + line(service.entry.galaxyName);
      await writeFile(join(service.root, path), code);
      service.docs.content = JSON.stringify({
        ...JSON.parse(service.docs.content),
        generation: {
          mode: 'full',
          fileFingerprints: { [path]: createHash('sha256').update(code).digest('hex') },
        },
      });
    }
    const prompts: string[] = [];
    const url = await world([a.entry, b.entry], 3000, (prompt) => {
      prompts.push(prompt);
      if (prompts.length === 1)
        return 'В галактиках используются разные имена маршрута [E1] и [E2].';
      const evidence = ['bus', 'rail'].map((name) => ({
        source: new RegExp('(S\\d+) · ' + name + ':index.ts').exec(prompt)?.[1],
        quote: line(name),
      }));
      return JSON.stringify({
        verdicts: [
          { id: 1, status: 'supported', reason: 'Строковые константы различаются.', evidence },
        ],
      });
    });
    const stream = await events(url + '/api/chat', {
      question: 'Маршруты совпадают?',
      scope: 'all',
    });
    expect(prompts).toHaveLength(2);
    for (const name of ['bus', 'rail']) {
      expect(prompts[0]).toContain(name + ' evidence');
      expect(prompts[0]).not.toContain(line(name));
      expect(prompts[1]).toContain(line(name));
    }
    expect(stream.at(-1).verification.confirmed).toMatchObject([
      { path: 'bus:index.ts', fromLine: 3, additional: [{ path: 'rail:index.ts', fromLine: 3 }] },
    ]);
    expect(stream.at(-1).usage.calls).toBe(2);
    expect(a.search).toHaveBeenCalledOnce();
    expect(b.search).toHaveBeenCalledOnce();
    expect(JSON.stringify(stream)).not.toContain('sourceTicket');
  });

  it('сбрасывает устаревшую оценку при изменении файла между ответом и запросом Критика', async () => {
    const a = await member('train');
    const old = 'export const value = 41;';
    const fresh = 'export const value = 42;';
    await writeFile(join(a.root, path), old);
    a.docs.content = JSON.stringify({
      ...JSON.parse(a.docs.content),
      generation: {
        mode: 'full',
        fileFingerprints: { [path]: createHash('sha256').update(old).digest('hex') },
      },
    });
    const prompts: string[] = [];
    const url = await world([a.entry], 3000, async (prompt) => {
      prompts.push(prompt);
      if (prompts.length === 1) {
        await writeFile(join(a.root, path), fresh);
        return 'Значение константы равно 41 [E1].';
      }
      if (prompts.length === 2) return 'Значение константы равно 42 [E1].';
      return JSON.stringify({
        verdicts: [
          { id: 1, status: 'supported', reason: 'В коде указано 42.', source: 'S1', quote: fresh },
        ],
      });
    });
    const stream = await events(url + '/api/chat', { question: 'Чему равно value?', scope: 'all' });
    expect(prompts).toHaveLength(3);
    expect(prompts[0]).not.toContain(old);
    expect(prompts[1]).toContain(fresh);
    expect(stream.filter((event) => event.type === 'answer-reset')).toHaveLength(1);
    expect(stream.filter((e) => e.type === 'answer-done').at(-1).text).toContain('42');
    expect(stream.at(-1).verification.confirmed).toMatchObject([
      { path: 'train:index.ts', quote: fresh },
    ]);
    expect(stream.at(-1).usage.sourceChecks).toMatchObject([{ path, changedDuring: true }]);
  });

  it('для дочитывания требует прежний снимок, проверенный путь, область и действующий билет', async () => {
    const a = await member('train');
    const code = Array.from({ length: 1200 }, (_, i) => '// маркер ' + (i + 1)).join('\r\n');
    const fingerprint = createHash('sha256').update(code).digest('hex');
    await writeFile(join(a.root, path), code);
    a.docs.content = JSON.stringify({
      ...JSON.parse(a.docs.content),
      generation: { mode: 'full', fileFingerprints: { [path]: fingerprint } },
    });
    const search = searchResults.parse(
      await (
        await post(a.url + '/api/world/search', {
          universe,
          galaxyName: 'train',
          query: 'маркер',
          chat: true,
        })
      ).json(),
    );
    const body = {
      query: 'маркер',
      ticket: search.sourceTicket,
      target: search.target,
      generation: search.generation,
      paths: [path],
    };
    const check = (args: object) => post(a.url + '/api/world/sources', { ...body, ...args });
    const excerpt = async (args: object) =>
      sourceResponse.parse(await (await check(args)).json()).files[0]!.excerpt;
    const review = { fingerprint, fromLine: 777, toLine: 778 };
    expect((await check({ review })).status).toBe(409);
    expect(await excerpt({})).toBeUndefined();
    expect((await check({ review, paths: ['missing.ts'] })).status).toBe(409);
    expect((await check({ review: { ...review, fingerprint: 'a'.repeat(64) } })).status).toBe(409);
    expect((await check({ review, target: { ...search.target, galaxyName: 'rail' } })).status).toBe(
      409,
    );
    expect((await check({ review, generation: 'old' })).status).toBe(409);
    expect(await excerpt({ review })).toBe('777: // маркер 777\n778: // маркер 778');
    const large = await excerpt({ review: { fingerprint } });
    expect(large?.length).toBeLessThanOrEqual(6000);
    for (const line of large!.split('\n')) expect(line).toMatch(/^(\d+): \/\/ маркер \1$/);
    await writeFile(join(a.root, path), '// другая версия');
    expect((await check({ review })).status).toBe(409);
    await writeFile(join(a.root, path), code);
    expect((await check({ review })).status).toBe(409);
    expect((await check({ compare: { [path]: fingerprint } })).status).toBe(200);
  });

  it('без явного провайдера отвечает выдержками и не запускает маршрутизатор из окружения', async () => {
    const forbidden = vi.fn();
    const fake = express();
    fake.use((_req, res) => {
      forbidden();
      res.sendStatus(403);
    });
    const endpoint = await listen(fake);
    vi.stubEnv('OPEN_AI_API_KEY', 'unused');
    vi.stubEnv('RAG_BASE_URL', endpoint);
    vi.stubEnv('RAG_ANSWER_MODEL', 'unconfigured');
    try {
      const rail = await member('rail');
      const app = await createApp('.', {}, {}, { world: true, universe, galaxies: [rail.entry] });
      const url = await listen(app);
      const chat = await events(url + '/api/chat', { scope: 'all', question: 'rail' });
      expect(chat.at(-2).text).toContain('Модель ответа не настроена');
      expect(chat.at(-1).usage.calls).toBe(0);
      const plan = await events(url + '/api/plan', {
        scope: 'all',
        task: 'Исправь только галактику rail',
      });
      expect(plan.at(-1).type).toBe('done');
      expect(rail.plan).toHaveBeenCalledOnce();
      expect(forbidden).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('не совмещает одинаковые пути и идентификаторы узлов, не сравнивает несоизмеримые локальные баллы', async () => {
    const a = await member('bus'),
      b = await member('rail');
    const url = await world([a.entry, b.entry]);
    const result = (await (
      await post(url + '/api/search', { query: 'rail', scope: 'all' })
    ).json()) as WorldResult;
    expect(result.partial).toBe(false);
    expect(result.hits.map((h) => h.projectId)).toEqual(['db-rail', 'db-bus']);
    expect(result.hits[0]).toMatchObject({
      galaxyName: 'rail',
      generation: 'gen-rail',
      path,
      nodeId: 'sameId',
      fromLine: 3,
      toLine: 4,
    });
    expect(pagesOfHits([a.fragment, b.fragment], 10)).toHaveLength(2);
    const stream = await events(url + '/api/chat', { scope: 'all', question: 'rail' });
    expect(stream[0]).toMatchObject({ type: 'world', partial: false });
    expect(stream.filter((e) => e.type === 'answer-done').at(-1).text).toContain(
      '[rail:index.ts:3]',
    );
    expect(stream.filter((e) => e.type === 'answer-done').at(-1).text).toContain('bus evidence');
    expect(stream.at(-1).sources.sort()).toEqual(['bus:index.ts:3', 'rail:index.ts:3']);
  });
  it('запрашивает только выбранную галактику и получает его текущее поколение без общего кеша', async () => {
    const a = await member('bus'),
      b = await member('rail');
    const url = await world([a.entry, b.entry]);
    const scope = { galaxyName: 'rail' };
    const body = { query: 'rail', scope };
    expect(
      ((await (await post(url + '/api/search', body)).json()) as WorldResult).hits,
    ).toHaveLength(1);
    b.docs.generation = 'v2';
    expect(
      ((await (await post(url + '/api/search', body)).json()) as WorldResult).hits[0]?.generation,
    ).toBe('v2');
    expect(a.search).not.toHaveBeenCalled();
    const doc = await fetch(url + '/api/documentation?galaxyName=rail');
    expect(((await doc.json()) as { rootDir: string }).rootDir).toBe(b.root);
    expect(doc.headers.get('etag')).toBe('"v2"');
    const head = await fetch(url + '/api/documentation?galaxyName=rail', { method: 'HEAD' });
    expect(head.headers.get('x-cognidoc-target')).toBe(doc.headers.get('x-cognidoc-target'));
    expect(head.headers.get('x-cognidoc-planner')).toBe('outline-v1');
    expect((await post(url + '/api/search', { query: 'q' })).status).toBe(400);
    expect(
      (await post(url + '/api/search', { query: 'q', scope: { galaxyName: 'x' } })).status,
    ).toBe(404);
    expect((await fetch(url + '/api/documentation?galaxyName=x')).status).toBe(404);
  });
  it('сохраняет работающих соседей и показывает частичный ответ при таймауте, подмене галактики или перенаправлении', async () => {
    const a = await member('rail'),
      other = await member('bus');
    const slow = express(),
      redirect = express();
    slow.use(() => {});
    redirect.use((_req, res) => res.redirect(307, other.url + '/api/world/search'));
    const url = await world(
      [
        a.entry,
        { galaxyName: 'wrong', url: other.url },
        { galaxyName: 'slow', url: await listen(slow) },
        { galaxyName: 'redirect', url: await listen(redirect) },
      ],
      300,
    );
    const overview = (await (await fetch(url + '/api/world/overview')).json()) as {
      partial: boolean;
      galaxies: { summary: { files: number } }[];
      failures: unknown[];
    };
    expect(overview.partial).toBe(true);
    expect(overview.galaxies[0]?.summary.files).toBe(1);
    expect(overview.failures).toHaveLength(3);
    const stream = await events(url + '/api/chat', { scope: 'all', question: 'rail' });
    expect(stream[0].partial).toBe(true);
    expect(stream[0].failures).toHaveLength(3);
    expect(stream[0].failures[1].error).toMatch(/время ожидания/);
    expect(stream.filter((e) => e.type === 'answer-done').at(-1).text).not.toContain(
      'Неполный поиск',
    );
    expect(stream.at(-1).verification).toMatchObject({
      reason: 'world_partial',
      details: { limits: expect.arrayContaining([expect.stringContaining('галактики')]) },
    });
    expect(stream.at(-1).sources).toEqual(['rail:index.ts:3']);
    expect(stream.at(-1)).toMatchObject({ partial: true, failures: stream[0].failures });
    expect(other.search).not.toHaveBeenCalled();
  });
  it('при публикации из чужого корня не выдаёт даже совпадающие пути', async () => {
    const a = await member('rail'),
      b = await member('bus');
    const url = await world([a.entry]);
    const search = async () =>
      await (await post(url + '/api/search', { query: 'rail', scope: 'all' })).json();
    expect(await search()).toMatchObject({ partial: false });
    a.docs.generation = 'foreign';
    a.docs.content = b.docs.content;
    expect(await search()).toMatchObject({ partial: true, hits: [] });
    expect((await fetch(url + '/api/documentation?galaxyName=rail')).status).toBe(503);
  });
  it('не подмешивает фрагменты другого projectId', async () => {
    const a = await member('rail');
    a.fragment.projectId = 'somebody-else';
    const url = await world([a.entry]);
    const result = await (await post(url + '/api/search', { query: 'q', scope: 'all' })).json();
    expect(result).toMatchObject({ partial: true, hits: [], failures: [{ galaxyName: 'rail' }] });
  });
  it('отделяет контекст соседей от цели и хранит проверяемый план только у участника', async () => {
    const a = await member('bus'),
      b = await member('rail');
    const url = await world([a.entry, b.entry]);
    const request = { task: 'добавить комментарий', scope: { galaxyName: 'bus' } };
    expect((await post(url + '/api/plan', { task: request.task })).status).toBe(400);
    expect((await post(url + '/api/plan', { ...request, targetGalaxy: 'x' })).status).toBe(400);
    const body = { ...request, targetGalaxy: 'rail' };
    const stream = await events(url + '/api/plan', body);
    const done = stream.at(-1);
    expect(done.target).toMatchObject({ galaxyName: 'rail', projectId: 'db-rail', universe });
    expect(done.plan.target).toEqual(done.target);
    expect(done.plan.report).toContain('bus evidence');
    expect(done.url.startsWith(b.url + '/build/')).toBe(true);
    expect(a.plan).not.toHaveBeenCalled();
    expect(b.search).not.toHaveBeenCalled();
    const plans = async (url: string) =>
      ((await (await fetch(url + '/api/builds')).json()) as { plans: { target: unknown }[] }).plans;
    expect(await plans(a.url)).toHaveLength(0);
    expect((await plans(b.url))[0]?.target).toEqual(done.target);
    const instructions = (await loadInstructions(done.url)).instructions;
    expect(instructions.target).toEqual(done.target);
    await expect(assertPlanTarget(a.root, instructions.target!)).rejects.toThrow(/другой папки/);
    await expect(assertPlanTarget(b.root, instructions.target!)).resolves.toBeUndefined();
    const link = new URL(done.url);
    link.searchParams.set('projectId', 'db-bus');
    expect((await fetch(link)).status).toBe(409);
    expect((await fetch(link.origin + link.pathname)).status).toBe(409);
    const wrong = { ...done.target, galaxyName: 'bus' };
    expect((await events(url + '/api/plan', { ...body, target: wrong })).at(-1).type).toBe('error');
    expect((await post(b.url + '/api/plan', { task: 'fix', target: wrong })).status).toBe(409);
    expect(b.plan).toHaveBeenCalledTimes(1);
    const outline = (
      await events(url + '/api/plan', {
        ...body,
        mode: 'outline',
        workspace: b.root,
        target: done.target,
        generation: b.docs.generation,
      })
    ).at(-1);
    expect(outline.sources).toHaveLength(1);
    expect(outline.url).toBeUndefined();
    expect(await plans(b.url)).toHaveLength(1);
    expect(await readFile(join(a.root, path), 'utf8')).toBe('bus');
  });
  it('рассылает изменения только в b, d, e и не выдаёт планы чужим рабочим папкам', async () => {
    const galaxies = await Promise.all(['a', 'b', 'c', 'd', 'e'].map((name) => member(name)));
    const url = await world(galaxies.map((item) => item.entry));
    const stream = await events(url + '/api/plan', {
      scope: 'all',
      task: 'Обнови проект b и галактики d, e. Не меняй c.',
    });
    const done = stream.at(-1);
    expect(done).toMatchObject({
      type: 'done',
      partial: false,
      plans: [
        { target: { galaxyName: 'b' } },
        { target: { galaxyName: 'd' } },
        { target: { galaxyName: 'e' } },
      ],
    });
    expect(done.target).toBeUndefined();
    expect(done.url).toBeUndefined();
    expect(stream.filter((x) => x.type === 'galaxy-plan')).toHaveLength(3);
    expect(stream.filter((x) => x.type === 'done')).toHaveLength(1);
    expect(galaxies.map((item) => item.plan.mock.calls.length)).toEqual([0, 1, 0, 1, 1]);
    expect((await fetch(url + '/api/builds')).status).toBe(400);
    expect((await fetch(url + '/api/builds?rootId=' + '0'.repeat(64))).status).toBe(404);
    for (const galaxy of galaxies) {
      const galaxyName = galaxy.entry.galaxyName;
      const rootId = await workspaceRootId(galaxy.root);
      const response = await fetch(url + '/api/builds?rootId=' + rootId);
      expect(response.status).toBe(200);
      const listing = (await response.json()) as { plans: { id: string; url: string }[] };
      expect(listing).toMatchObject({ world: true, rootId, target: { galaxyName, rootId } });
      const match = done.plans.find(
        (item: { target: { galaxyName: string } }) => item.target.galaxyName === galaxyName,
      );
      expect(listing.plans).toHaveLength(match ? 1 : 0);
      if (match) {
        expect(listing.plans[0]).toMatchObject({
          target: match.target,
          id: match.id,
          url: match.url,
          operations: 1,
        });
        expect((await loadInstructions(match.url)).instructions.target).toEqual(match.target);
      }
      const doc = url + '/api/documentation?published=1&rootId=' + rootId;
      const head = await fetch(doc, { method: 'HEAD' });
      expect(head.status).toBe(200);
      expect(head.headers.get('x-cognidoc-world')).toBe('1');
      expect(head.headers.get('x-cognidoc-chats')).toBe('1');
      expect(JSON.parse(decodeURIComponent(head.headers.get('x-cognidoc-target')!))).toMatchObject({
        galaxyName,
        rootId,
      });
      expect((await fetch(doc + '&galaxyName=unknown')).status).toBe(409);
    }
  });

  it('по смыслу задачи выбирает несколько галактик, разделяет местные задачи и сверяет прежние привязки', async () => {
    const a = await member('rail'),
      b = await member('bus'),
      c = await member('admin');
    a.fragment.text = 'Оформление билета, принимает проездной';
    b.fragment.text = 'Отображение стоимости проезда';
    const choose = vi.fn<(prompt: string) => string>(() =>
      JSON.stringify({
        galaxies: [
          { galaxyName: 'rail', task: 'Проверь тариф' },
          { galaxyName: 'bus', task: 'Покажи скидку' },
          'rail',
        ],
        contract: 'price в копейках',
      }),
    );
    const url = await world([a.entry, b.entry, c.entry], 3000, choose);
    const task = 'Покажи скидку при оформлении билета';
    const done = (await events(url + '/api/plan', { task, scope: 'all' })).at(-1);
    expect(choose).toHaveBeenCalledOnce();
    expect(choose.mock.calls[0]![0]).toContain(a.fragment.text);
    expect(choose.mock.calls[0]![0]).toContain(b.fragment.text);
    expect(done.plans).toHaveLength(2);
    expect(a.plan.mock.calls[0]![2].worldContext).toContain('Проверь тариф');
    expect(a.plan.mock.calls[0]![0]).toBe('Проверь тариф');
    expect(b.plan.mock.calls[0]![0]).toBe('Покажи скидку');
    expect(b.plan.mock.calls[0]![2].worldContext).toContain('Покажи скидку');
    expect(b.plan.mock.calls[0]![2].worldContext).toContain('price в копейках');
    expect(c.plan).not.toHaveBeenCalled();
    const wrong = { ...done.plans[1].target, rootId: 'f'.repeat(64) };
    const again = (
      await events(url + '/api/plan', {
        task: 'Учти льготу',
        scope: 'all',
        targets: [done.plans[0].target, wrong],
      })
    ).at(-1);
    expect(again).toMatchObject({
      type: 'done',
      partial: true,
      failures: [{ galaxyName: 'bus' }],
      plans: [{ target: done.plans[0].target }],
    });
    expect(a.plan).toHaveBeenCalledTimes(2);
    expect(b.plan).toHaveBeenCalledOnce();
    expect(c.plan).not.toHaveBeenCalled();
  });

  it('отбрасывает исключённые имена даже при неудачном выборе модели и не угадывает галактику по префиксу', async () => {
    const a = await member('api'),
      b = await member('api-v2');
    const choose = vi
      .fn()
      .mockReturnValueOnce('{"galaxies":["api","api-v2"]}')
      .mockReturnValueOnce('битый JSON');
    const url = await world([a.entry, b.entry], 3000, choose);
    for (const task of [
      'Исправь только проект api, не трогай галактику api-v2',
      'Update project api-v2',
    ]) {
      const done = (await events(url + '/api/plan', { task, scope: 'all' })).at(-1);
      expect(done.plans).toHaveLength(1);
    }
    expect(a.plan).toHaveBeenCalledOnce();
    expect(b.plan).toHaveBeenCalledOnce();
    expect(a.plan.mock.calls[0]![0]).toContain('только');
    expect(b.plan.mock.calls[0]![0]).toContain('Update');
  });

  it('при жёстком списке не расширяет выбор на соседей из запроса и учитывает отрицания при уточнении', async () => {
    const a = await member('srv-a'),
      b = await member('srv-b'),
      c = await member('srv-c');
    const choose = vi.fn().mockReturnValue('{"galaxies":["srv-a","srv-b","srv-c"]}');
    const url = await world([a.entry, b.entry, c.entry], 3000, choose);
    const first = (
      await events(url + '/api/plan', {
        task: 'Исправь только в проектах srv-a и srv-b по примеру srv-c.',
        scope: 'all',
      })
    ).at(-1);
    expect(first.plans).toHaveLength(2);
    const next = (
      await events(url + '/api/plan', {
        task: 'Как в srv-b, измени srv-a. Галактику srv-b оставь без изменений, не трогай srv-c.',
        scope: 'all',
        context: 'Прошлая задача: обновить srv-b.',
      })
    ).at(-1);
    expect(next.plans).toHaveLength(1);
    expect(next.target.galaxyName).toBe('srv-a');
    expect(a.plan).toHaveBeenCalledTimes(2);
    expect(b.plan).toHaveBeenCalledOnce();
    expect(c.plan).not.toHaveBeenCalled();
  });

  it('при сбое маршрутизатора сопоставляет описание с найденными фрагментами и не публикует пустой план', async () => {
    const a = await member('rail'),
      b = await member('bus'),
      c = await member('admin');
    a.fragment.text = 'Посадочные места вагона';
    b.fragment.text = 'Выбор посадочных мест';
    const url = await world([a.entry, b.entry, c.entry]);
    b.plan.mockResolvedValueOnce({
      instructions: { version: 1, summary: 'Ручная проверка', steps: [], operations: [] },
      report: '',
      sources: [],
      diffs: [],
      files: [],
      missing: [],
    });
    const done = (
      await events(url + '/api/plan', {
        task: 'Добавить скидку на посадочные билеты',
        scope: 'all',
      })
    ).at(-1);
    expect(done.plans).toHaveLength(2);
    expect(done.plans[1].url).toBeUndefined();
    expect(c.plan).not.toHaveBeenCalled();
    const rootId = await workspaceRootId(b.root);
    expect(await (await fetch(url + '/api/builds?rootId=' + rootId)).json()).toMatchObject({
      plans: [],
    });
  });

  it('выбор одной галактики через scope и прежние названия полей продолжают работать', async () => {
    const a = await member('rail'),
      b = await member('bus');
    const url = await world([a.entry, b.entry]);
    const task = 'добавить комментарий';
    for (const scope of [{ galaxyName: 'rail' }, { projectName: 'rail' }]) {
      const done = (await events(url + '/api/plan', { task, scope })).at(-1);
      expect(done.target.galaxyName).toBe('rail');
      expect(done.plans).toHaveLength(1);
    }
    expect(
      (await events(url + '/api/plan', { task, scope: 'all', targetProject: 'bus' })).at(-1).target
        .galaxyName,
    ).toBe('bus');
    expect(
      (
        await post(url + '/api/plan', {
          task,
          scope: 'all',
          targetGalaxy: 'rail',
          targetProject: 'bus',
        })
      ).status,
    ).toBe(400);
    expect((await fetch(url + '/api/documentation?projectName=bus')).status).toBe(200);
    expect((await fetch(url + '/api/documentation?projectName=bus&galaxyName=rail')).status).toBe(
      400,
    );
  });

  it('несколько окон разделяют опрос корней и отбрасывают подмену галактики в полученном списке', async () => {
    const target = { rootId: 'a'.repeat(64), galaxyName: 'real', projectId: 'db', universe };
    const app = express();
    const seen = vi.fn();
    app.get('/api/health', (_req, res) => {
      seen();
      res.json({ target });
    });
    app.get('/api/builds', (_req, res) => {
      res.json({
        target,
        plans: [
          {
            target: { ...target, galaxyName: 'other' },
            id: '7e94161a-8fd5-49a3-9638-4aec023e8b3c',
            summary: 'unrelated',
            operations: 1,
          },
        ],
      });
    });
    const url = await world([{ url: await listen(app), galaxyName: 'real' }]);
    const responses = await Promise.all(
      [0, 1, 2].map(() => fetch(url + '/api/builds?rootId=' + target.rootId)),
    );
    expect(seen).toHaveBeenCalledOnce();
    for (const response of responses) {
      expect(response.status).toBe(503);
      expect(await response.text()).not.toContain('unrelated');
    }
  });

  it('обновляет публикацию только для открытой рабочей папки', async () => {
    const a = await member('rail'),
      b = await member('bus');
    const url = await world([a.entry, b.entry]);
    expect((await post(url + '/api/reload', {})).status).toBe(400);
    const rootId = await workspaceRootId(b.root);
    expect(await (await post(url + '/api/reload?rootId=' + rootId, {})).json()).toEqual({
      pages: 1,
    });
    expect((await post(a.url + '/api/reload?rootId=' + rootId, {})).status).toBe(409);
    expect(a.reload).not.toHaveBeenCalled();
    expect(b.reload).toHaveBeenCalledOnce();
  });

  it('при остановке закрывает все активные потоки и не публикует незавершённые планы', async () => {
    const a = await member('rail'),
      b = await member('bus');
    const signals: AbortSignal[] = [];
    for (const galaxy of [a, b])
      galaxy.plan.mockImplementationOnce(async (_task, _send, options) => {
        const { control } = options as { control: { signal: AbortSignal } };
        signals.push(control.signal);
        await new Promise((resolve) =>
          control.signal.addEventListener('abort', resolve, { once: true }),
        );
        throw new Error('отмена');
      });
    const url = await world([a.entry, b.entry]);
    const controller = new AbortController();
    const response = await fetch(url + '/api/plan', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ task: 'Измени bus и rail', scope: 'all' }),
      signal: controller.signal,
    });
    expect(response.status).toBe(200);
    await vi.waitFor(() => expect(signals).toHaveLength(2));
    const rootId = await workspaceRootId(a.root);
    const during = await fetch(url + '/api/builds?rootId=' + rootId, {
      signal: AbortSignal.timeout(2000),
    });
    expect(await during.json()).toMatchObject({ plans: [] });
    controller.abort();
    await vi.waitFor(() => expect(signals.every((signal) => signal.aborted)).toBe(true));
    for (const galaxy of [a, b])
      expect(await (await fetch(galaxy.url + '/api/builds')).json()).toMatchObject({ plans: [] });
  });

  it('оставляет обычный HTTP и старую ссылку без привязки при world:false', async () => {
    const a = await member('legacy', true);
    expect(await (await fetch(a.url + '/api/health')).json()).toMatchObject({
      status: 'ok',
      rootId: await workspaceRootId(a.root),
      pages: 1,
      chats: true,
    });
    expect((await fetch(a.url + '/api/world/member')).status).toBe(404);
    const done = (await events(a.url + '/api/plan', { task: 'исправить' })).at(-1);
    expect(done.target).toBeUndefined();
    expect(new URL(done.url).search).toBe('');
    expect((await fetch(done.url)).status).toBe(200);
  });
});
