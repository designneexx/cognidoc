import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { workspaceRootId } from '@cognidoc/apply';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { createRagBridge } from '../../src/mcp/ragBridge';
import { registerPlanning } from '../../src/tools/planning';

const task = 'Обновить расчёт тарифа';
const step = { file: 'quote.ts', title: 'Тариф', action: 'Изменить базовую ставку' };
const original = 'export const rate = 1;\r\n';
const sha256 = createHash('sha256').update(original).digest('hex');
const frame = (event: unknown) => `data: ${JSON.stringify(event)}\r\n\r\n`;

async function fixture(worldGalaxy?: string, automatic = false) {
  const root = await mkdtemp(join(tmpdir(), 'cognidoc MCP тест-'));
  const posts: {
    mode: string;
    task: string;
    generation: string;
    workspace: string;
    context?: string;
  }[] = [];
  const rag = {
    root,
    target: worldGalaxy
      ? {
          universe: 'shop',
          galaxyName: worldGalaxy,
          projectId: 'project1',
          rootId: await workspaceRootId(root),
        }
      : undefined,
    generation: 'publication-1',
    outline: true,
    reply: 'ok',
    disconnected: false,
  };
  const rootId = await workspaceRootId(root);
  const http = createServer(async (req, res) => {
    if (
      req.url ===
        '/api/documentation?published=1' +
          (worldGalaxy && !automatic
            ? '&galaxyName=' + encodeURIComponent(worldGalaxy)
            : '&rootId=' + rootId) &&
      (req.method === 'HEAD' || req.method === 'GET')
    ) {
      res.setHeader('X-Source-Root', encodeURIComponent(rag.root));
      if (automatic) res.setHeader('X-Cognidoc-World', '1');
      if (rag.target)
        res.setHeader('X-Cognidoc-Target', encodeURIComponent(JSON.stringify(rag.target)));
      if (rag.generation) res.setHeader('ETag', `"${rag.generation}"`);
      if (rag.outline) res.setHeader('X-Cognidoc-Planner', 'outline-v1');
      res.end('{"pages":{}}');
      return;
    }
    if (req.method !== 'POST' || req.url !== '/api/plan') {
      res.writeHead(404).end();
      return;
    }
    req.setEncoding('utf8');
    let body = '';
    for await (const chunk of req) body += chunk;
    posts.push(JSON.parse(body));
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    res.write(': heartbeat\r\n\r\n');
    res.write(frame({ type: 'stage', stage: 'select', note: 'Выбираю файлы' }));
    if (rag.reply === 'wait') {
      res.once('close', () => {
        rag.disconnected = true;
      });
      return;
    }
    if (rag.reply === 'error') {
      res.end(frame({ type: 'error', message: 'Ошибка модели' }));
      return;
    }
    if (rag.reply === 'cut') {
      res.end('data: {"type":"done"');
      return;
    }
    const sources = [
      { path: step.file, sha256 },
      { path: 'old.ts', sha256 },
      { path: 'new.ts', sha256: null },
    ];
    res.end(
      frame({
        type: 'done',
        id: randomUUID(),
        sources,
        target: rag.target,
        plan: {
          target: rag.reply === 'swapped' ? { ...rag.target, projectId: 'other' } : rag.target,
          summary: 'Изменение тарифа',
          steps: [step],
          missing: [],
          files: sources.map(({ path, sha256 }) => ({
            path,
            content: sha256 ? 'full' : 'new',
            editable: true,
          })),
          operations: rag.reply === 'operations' ? [{ op: 'delete', path: step.file }] : [],
        },
      }),
    );
  });
  const server = new McpServer({ name: 'planner', version: '1' });
  const client = new Client({ name: 'editor', version: '1' });
  onTestFinished(async () => {
    await client.close();
    await server.close();
    http.closeAllConnections();
    if (http.listening) await new Promise<void>((resolve) => http.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  });
  await writeFile(join(root, step.file), original);
  await writeFile(join(root, 'old.ts'), original);
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  const address = http.address();
  if (!address || typeof address === 'string') throw new Error('Не удалось получить порт HTTP');
  const bridge = createRagBridge(
    root,
    `http://127.0.0.1:${address.port}`,
    automatic ? undefined : worldGalaxy,
  );
  registerPlanning(server, bridge, root, { record: vi.fn() });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  const progress: string[] = [];
  async function call(name: string, args: Record<string, unknown>, error = false) {
    const result = CallToolResultSchema.parse(
      await client.callTool({ name, arguments: args }, undefined, {
        onprogress: (event) => {
          if (event.message) progress.push(event.message);
        },
      }),
    );
    const item = result.content[0];
    if (item?.type !== 'text') throw new Error('MCP не вернул текст');
    expect(Boolean(result.isError), item.text).toBe(error);
    return error ? item.text : JSON.parse(item.text);
  }
  return { root, posts, rag, bridge, call, progress, client };
}

describe('Планировщик MCP и локальный RAG', () => {
  it('находит галактику через физическую рабочую папку без явной подсказки', async () => {
    const { call, posts, rag } = await fixture('билеты', true);
    await call('docs_plan', { task });
    expect(posts[0]).toMatchObject({ scope: 'all', target: rag.target, targetGalaxy: 'билеты' });
  });
  it('запрашивает общий контекст для одного участника и отклоняет смену его индекса', async () => {
    const { call, posts, rag, root } = await fixture('касса');
    const target = rag.target!;
    const first = await call('docs_plan', { task });
    expect(first).toMatchObject({ target, plan: { target } });
    expect(posts).toEqual([
      {
        mode: 'outline',
        workspace: root,
        generation: rag.generation,
        task,
        target,
        targetGalaxy: 'касса',
        scope: 'all',
      },
    ]);
    expect(await call('docs_plan_status', { planId: first.planId })).toMatchObject({ target });
    rag.target = { ...target, projectId: 'another' };
    expect(await call('docs_plan_status', { planId: first.planId }, true)).toContain('изменилась');
    expect(await call('docs_plan', { task }, true)).toContain('изменилась');
    expect(posts).toHaveLength(1);
  });

  it('не передаёт задачу при потере target или ином корне и не выдаёт подменённый план', async () => {
    const { call, rag, posts } = await fixture('billing');
    const target = rag.target!;
    rag.target = undefined;
    expect(await call('docs_plan', { task }, true)).toContain('COGNIDOC_WORLD_GALAXY');
    rag.target = { ...target, rootId: '0'.repeat(64) };
    expect(await call('docs_plan', { task }, true)).toContain('другой папки');
    expect(posts).toHaveLength(0);
    rag.target = target;
    rag.reply = 'swapped';
    expect(await call('docs_plan', { task }, true)).toContain('изменилась');
    expect(posts).toHaveLength(1);
  });

  it('один раз запрашивает outline и повторно использует его в пределах публикации', async () => {
    const { call, root, posts, rag, progress, bridge } = await fixture();
    expect(await bridge.documents.documentation()).toEqual({
      generation: rag.generation,
      content: '{"pages":{}}',
    });
    const first = await call('docs_plan', { task });
    expect(first).toMatchObject({
      stale: false,
      generationChanged: false,
      plan: { steps: [step], operations: [] },
      checksReportedByAgent: [],
    });
    expect(progress).toContain('Выбираю файлы');
    expect(await call('docs_plan', { task })).toMatchObject({ reused: true, planId: first.planId });
    expect(posts).toEqual([{ mode: 'outline', workspace: root, generation: rag.generation, task }]);
    rag.generation = 'publication-2';
    expect(await call('docs_plan_status', { planId: first.planId })).toMatchObject({
      generationChanged: true,
      stale: true,
    });
    expect(posts).toHaveLength(1);
    expect((await call('docs_plan', { task })).planId).not.toBe(first.planId);
    expect(posts[1]?.generation).toBe(rag.generation);
  });

  it('сверяет диск, сохраняет сообщённые агентом проверки и отделяет историю от уточнения', async () => {
    const { call, root, posts } = await fixture();
    const { planId } = await call('docs_plan', { task });
    await writeFile(join(root, step.file), 'export const rate = 2;\r\n');
    await rm(join(root, 'old.ts'));
    await writeFile(join(root, 'new.ts'), '// тест');
    const checks = [{ name: 'Расчёт доставки', outcome: 'failed', detail: 'Ожидалось 2' }];
    const status = await call('docs_plan_status', { planId, checks });
    expect(status.stale).toBe(true);
    expect(status.files).toMatchObject([
      { path: step.file, state: 'modified', base: sha256 },
      { path: 'old.ts', state: 'deleted', current: null },
      { path: 'new.ts', state: 'created', base: null },
    ]);
    expect((await call('docs_plan_status', { planId })).checksReportedByAgent).toEqual(checks);
    expect(await call('docs_plan', { task })).toMatchObject({
      planId,
      reused: true,
      stale: true,
      checksReportedByAgent: checks,
    });
    expect(posts).toHaveLength(1);
    const clarification = 'Учти провал проверки доставки';
    const next = await call('docs_plan', { task: clarification, parentId: planId });
    expect(next.planId).not.toBe(planId);
    expect(posts).toHaveLength(2);
    expect(posts[1]?.task).toBe(clarification);
    for (const detail of [task, step.action, checks[0]!.name, 'failed', 'modified']) {
      expect(posts[1]?.context).toContain(detail);
    }
    expect(await call('docs_plan', { task: clarification, parentId: planId })).toMatchObject({
      planId: next.planId,
      reused: true,
    });
    await call('docs_plan', { task, parentId: randomUUID() }, true);
    expect(posts).toHaveLength(2);
  });

  it.each(['другая папка', 'старый сервер', 'отсутствует ETag'])(
    'отказывает до POST, если %s',
    async (reason) => {
      const { rag, posts, call } = await fixture();
      if (reason === 'другая папка') rag.root = join(rag.root, 'other');
      if (reason === 'старый сервер') rag.outline = false;
      if (reason === 'отсутствует ETag') rag.generation = '';
      expect(await call('docs_plan', { task }, true)).toContain('outline-v1');
      expect(posts).toHaveLength(0);
    },
  );

  it.each(['https://example.org', 'http://127.0.0.1:8000/path', 'http://user@localhost:8888'])(
    'не принимает адрес %s',
    (url) => {
      expect(() => createRagBridge(tmpdir(), url)).toThrow('COGNIDOC_RAG_URL');
    },
  );

  it.each(['error', 'cut', 'operations'])(
    'отклоняет SSE %s и допускает безопасный повтор',
    async (reply) => {
      const { call, root, rag, posts } = await fixture();
      rag.reply = reply;
      const error = await call('docs_plan', { task }, true);
      if (reply === 'error') expect(error).toContain('Ошибка модели');
      if (reply === 'cut') expect(error).toContain('без итогового плана');
      expect(await readFile(join(root, step.file), 'utf8')).toBe(original);
      rag.reply = 'ok';
      expect((await call('docs_plan', { task })).stale).toBe(false);
      expect(posts).toHaveLength(2);
    },
  );

  it('не запускает второй запрос до завершения первого и закрывает HTTP при отмене MCP', async () => {
    const { call, client, posts, rag } = await fixture();
    rag.reply = 'wait';
    const controller = new AbortController();
    const pending = client.callTool({ name: 'docs_plan', arguments: { task } }, undefined, {
      signal: controller.signal,
      timeout: 3000,
    });
    const rejected = expect(pending).rejects.toThrow();
    await vi.waitFor(() => expect(posts).toHaveLength(1));
    expect(await call('docs_plan', { task }, true)).toContain('уже формируется');
    expect(posts).toHaveLength(1);
    controller.abort();
    await rejected;
    await vi.waitFor(() => expect(rag.disconnected).toBe(true));
    rag.reply = 'ok';
    expect((await call('docs_plan', { task })).stale).toBe(false);
    expect(posts).toHaveLength(2);
  });
});
