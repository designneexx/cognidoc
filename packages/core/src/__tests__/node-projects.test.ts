import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { NodeGraphSettings } from '@cognidoc/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthorRole, loadConfig } from '../config';
import type { CompletionRequest, Provider } from '../llm/provider';
import type { Documentation } from '../system/emit/documentation';
import { createInMemoryCache } from '../system/io/fsCache';
import { createInMemoryOutputSink } from '../system/io/fsOutputSink';
import { createInMemoryStorage } from '../system/io/fsStorage';
import { stubFromShape } from '../system/io/json';
import { conduct } from '../system/orchestration/conductor';
import { makeProject } from './fixture';

vi.mock('../system/io/logger', () => ({
  configureProgress: vi.fn(),
  endPhases: vi.fn(),
  info: vi.fn(),
  step: vi.fn(),
  warn: vi.fn(),
  itemDone: vi.fn(),
  itemFailed: vi.fn(),
  itemStarted: vi.fn(),
  phase: vi.fn(),
  setUnits: vi.fn(),
}));

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function project(files: Record<string, string>) {
  const { rootDir, cleanup } = makeProject(files);
  cleanups.push(cleanup);
  return rootDir;
}

const client = "export function submit() { return axios.post('/jobs', {}); }";

function runner(root: string, projectId: string, projects?: NodeGraphSettings['projects']) {
  const calls: CompletionRequest[] = [];
  const provider: Provider = {
    async complete(request) {
      calls.push(request);
      let value = stubFromShape(request.shape, request.role);
      if (request.role === AuthorRole.Engineer)
        value = { significance: 'standalone', description: 'Узел ' + request.label, questions: [] };
      if (request.role === AuthorRole.Critic)
        value = { assessment: 'supported', reason: 'Маршрут и метод совпадают у обеих сторон.' };
      return {
        model: 'fixture',
        finishReason: 'stop',
        text: request.shape.kind === 'string' ? String(value) : JSON.stringify(value),
      };
    },
  };
  const config = loadConfig(
    { nodeGraph: true, mode: 'fast', tokenBudget: 0, useCache: true },
    {
      nodeGraph: { projectId, projects },
      responseFormat: 'json',
      contextTokens: 32768,
    },
  );
  const ports = {
    output: createInMemoryOutputSink(),
    cache: createInMemoryCache(),
    storage: createInMemoryStorage(),
  };
  return async () => {
    calls.length = 0;
    const result = await conduct(root, { ...config, verifyClaimLimit: 5, provider }, ports);
    const raw = ports.output.documentation!.content;
    const doc: Documentation = JSON.parse(raw);
    const snapshot = await ports.storage.get({ kind: 'documentation', projectId: root });
    expect(snapshot?.payload).toEqual(doc.nodeGraph);
    return {
      graph: doc.nodeGraph!,
      pages: doc.pages,
      raw,
      generation: result.generation,
      calls: [...calls],
    };
  };
}

describe('подключение соседних проектов в узловом режиме', () => {
  it('сопоставляет узлы с одинаковыми путями в независимых проектах через опубликованный снимок', async () => {
    const root = project({
      'service/src/main.ts': "export function register() {\n  app.post('/jobs', enqueue);\n}",
      'web/src/main.ts': client,
    });
    const service = await runner(join(root, 'service'), 'service')();
    expect(service.generation).toMatchObject({ nodeGraph: true, complete: true });
    expect(service.graph.interfaces).toMatchObject([
      { method: 'http.handler', detail: 'POST /jobs' },
    ]);
    writeFileSync(join(root, 'service.json'), service.raw);
    const web = await runner(join(root, 'web'), 'web', [
      { projectId: 'service', graph: '../service.json' },
    ])();
    expect(web.generation.complete).toBe(true);
    const serverId = service.graph.interfaces![0].nodeId;
    const send = web.graph.nodes.find((n) => n.name === 'submit')!;
    expect(web.graph.hypotheses).toMatchObject([
      {
        from: send.id,
        to: serverId,
        type: 'http',
        status: 'supported',
        verdict: { checkedBy: 'critic' },
        evidence: [
          { projectId: 'web', relPath: 'src/main.ts' },
          { projectId: 'service', relPath: 'src/main.ts', fromLine: 2, reliability: 'weak' },
        ],
      },
    ]);
    expect(web.graph.hypotheses[0].confidence).toBeLessThanOrEqual(0.25);
    expect(web.graph.nodes.find((node) => node.id === serverId)).toMatchObject({
      external: true,
      name: 'register',
    });
    expect(web.graph.documentation.map((doc) => doc.id)).toEqual([send.id]);
    expect(web.pages['src/main.ts'].nodes?.map((node) => node.name)).toEqual(['submit']);
    expect(web.graph.interfaces?.every((item) => item.projectId === 'web')).toBe(true);
  });

  it('обновляет выводы после правки контракта без исходников сервиса и сохраняет кэш независимых узлов', async () => {
    const root = project({
      'web/main.ts': client + '\nexport const pageSize = 25;',
      'api.http': 'POST /jobs',
    });
    const run = runner(join(root, 'web'), 'web', [
      { projectId: 'service', contracts: ['../api.http'] },
    ]);
    const first = await run();
    expect(first.graph.hypotheses).toMatchObject([
      { type: 'contract', status: 'supported', detail: 'POST /jobs' },
    ]);
    const again = await run();
    expect(
      again.calls.filter((call) => [AuthorRole.Engineer, AuthorRole.Critic].includes(call.role)),
    ).toHaveLength(0);
    // Ключ и цитата маршрута те же. Изменилось только тело внешнего контракта.
    writeFileSync(join(root, 'api.http'), 'POST /jobs\nContent-Type: application/json');
    const amended = await run();
    expect(amended.graph.hypotheses[0].id).toBe(first.graph.hypotheses[0].id);
    expect(amended.calls.filter((call) => call.role === AuthorRole.Critic)).toHaveLength(1);
    expect(
      amended.calls.filter((call) => call.role === AuthorRole.Engineer).map((call) => call.label),
    ).toEqual([expect.stringContaining('submit')]);
    writeFileSync(join(root, 'api.http'), 'GET /jobs');
    const changed = await run();
    expect(changed.generation.sourceFingerprint).not.toBe(first.generation.sourceFingerprint);
    expect(changed.graph.hypotheses).toMatchObject([
      {
        status: 'unresolved',
        evidence: [{ direction: 'support' }, { direction: 'contradict', excerpt: 'GET /jobs' }],
      },
    ]);
    expect(changed.graph.hypotheses[0].to).toBeUndefined();
    const requests = changed.calls.filter((call) => call.role === AuthorRole.Engineer);
    expect(requests.map((call) => call.label)).toEqual([expect.stringContaining('submit')]);
  });

  it('не учитывает подключённый снимок внутри проекта вторично как местный исходник', async () => {
    const root = project({ 'main.ts': client, 'api.md': 'POST /jobs' });
    const { graph } = await runner(root, 'web', [
      { projectId: 'service', contracts: ['./api.md'] },
    ])();
    expect(graph.nodes.filter((node) => node.relPath === 'api.md')).toMatchObject([
      { projectId: 'service', external: true },
    ]);
    expect(graph.hypotheses).toMatchObject([{ type: 'contract', status: 'supported' }]);
  });

  it('использует интерфейсы неполного снимка с оговоркой и пропускает пробную публикацию', async () => {
    const root = project({
      'api/server.ts': "app.post('/jobs', enqueue);",
      'web/main.ts': client,
    });
    const source = JSON.parse((await runner(join(root, 'api'), 'api')()).raw);
    const run = runner(join(root, 'web'), 'web', [{ projectId: 'api', graph: '../api.json' }]);
    source.generation.complete = false;
    writeFileSync(join(root, 'api.json'), JSON.stringify(source));
    const partial = await run();
    expect(partial.generation.complete).toBe(false);
    expect(partial.graph.limitations.join(' ')).toContain('неполный снимок');
    expect(partial.graph.hypotheses[0].evidence.at(-1)?.reliability).toBe('weak');
    source.generation.dryRun = true;
    writeFileSync(join(root, 'api.json'), JSON.stringify(source));
    const dry = await run();
    expect(dry.graph.hypotheses[0].status).toBe('unresolved');
    expect(dry.graph.nodes.every((node) => !node.external)).toBe(true);
  });

  it('отмечает отсутствие внешнего источника, не выдавая локальное совпадение за переход', async () => {
    const root = project({ 'main.ts': client });
    const { graph, generation } = await runner(root, 'web', [
      { projectId: 'service', graph: 'missing.json' },
    ])();
    expect(generation.complete).toBe(false);
    expect(graph.hypotheses).toMatchObject([{ status: 'unresolved' }]);
    expect(graph.limitations.join(' ')).toContain('missing.json');
    expect(graph.documentation).toHaveLength(1);
  });

  it('отвергает повтор идентификатора собственного проекта', async () => {
    const run = runner(project({ 'main.ts': client }), 'web', [
      { projectId: 'web', contracts: ['missing.http'] },
    ]);
    await expect(run()).rejects.toThrow(/projectId/);
  });
});
