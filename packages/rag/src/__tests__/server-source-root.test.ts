import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Request, Response } from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startServer } from '../server';

const mocks = vi.hoisted(() => ({
  get: vi.fn(),
  listen: vi.fn(),
  info: vi.fn(),
  documentation: vi.fn(),
}));
vi.mock('express', () => ({
  default: Object.assign(
    () => ({
      all: vi.fn(),
      get: mocks.get,
      post: vi.fn(),
      put: vi.fn(),
      delete: vi.fn(),
      locals: {},
      use: vi.fn(),
      listen: mocks.listen,
    }),
    { json: vi.fn() },
  ),
}));
vi.mock('../chat/routes', () => ({ registerChatRoutes: vi.fn() }));
vi.mock('../logger', () => ({ log: { info: mocks.info } }));
vi.mock('../wiki', () => ({
  createWiki: async () => ({
    documentation: mocks.documentation,
    index: () => ({ config: { projectId: 'test' }, documentation: mocks.documentation }),
    size: () => 1,
  }),
}));
const roots: string[] = [];
beforeEach(() => {
  vi.clearAllMocks();
  mocks.listen.mockImplementation(() => {
    const server = new EventEmitter();
    queueMicrotask(() => server.emit('listening'));
    return server;
  });
});
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
async function fixture(explicitHasSource = false) {
  const explicit = await mkdtemp(join(tmpdir(), 'server-root-'));
  const recorded = await mkdtemp(join(tmpdir(), 'server-root-'));
  roots.push(explicit, recorded);
  const path = 'src/file.ts';
  const sources: Array<[string, string]> = [[recorded, 'export const answer = "recorded";']];
  if (explicitHasSource) sources.push([explicit, 'export const answer = "explicit";']);
  for (const [root, content] of sources) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
  mocks.documentation.mockResolvedValue({
    generation: 'old',
    content: JSON.stringify({
      project: 'Old',
      rootDir: recorded,
      pages: {
        [path]: {
          relPath: path,
          nodes: [{ name: 'answer', relPath: path, fromLine: 1, toLine: 1 }],
        },
      },
    }),
  });
  await startServer(explicit, 0);
  const invoke = async (route: string, query = {}) => {
    const callback = mocks.get.mock.calls.find(([name]) => name === route)?.[1];
    if (!callback) throw new Error(`Missing route: ${route}`);
    const response = {
      setHeader: vi.fn(),
      status: vi.fn().mockReturnThis(),
      end: vi.fn(),
      type: vi.fn().mockReturnThis(),
      send: vi.fn(),
      json: vi.fn(),
    };
    await callback({ query, headers: {} } as Request, response as unknown as Response);
    return response;
  };
  return { explicit, recorded, invoke };
}
describe('Source API root matches research', () => {
  it('binds a galaxy to loopback when it joins a universe', async () => {
    await startServer('.', 5729, {}, {}, { universe: 'rail', galaxyName: 'tickets' });
    expect(mocks.listen).toHaveBeenCalledWith(5729, '127.0.0.1');
    expect(mocks.info).toHaveBeenCalledWith('Cognidoc слушает http://127.0.0.1:5729');
  });

  it('rejects an occupied port without announcing readiness', async () => {
    const error = Object.assign(new Error('listen EADDRINUSE'), { code: 'EADDRINUSE' });
    mocks.listen.mockImplementationOnce(() => {
      const server = new EventEmitter();
      queueMicrotask(() => server.emit('error', error));
      return server;
    });
    await expect(startServer('.', 4455)).rejects.toBe(error);
    expect(mocks.info).not.toHaveBeenCalled();
  });

  it('uses documentation fallback for both the source header and entity contents', async () => {
    const { recorded, invoke } = await fixture();
    const docs = await invoke('/api/documentation');
    expect(docs.setHeader).toHaveBeenCalledWith('X-Source-Root', encodeURIComponent(recorded));
    const source = await invoke('/api/entity-source', {
      path: 'src/file.ts',
      name: 'answer',
      fromLine: '1',
    });
    expect(source.json).toHaveBeenCalledWith({ code: 'export const answer = "recorded";' });
  });
  it('keeps the explicit root when its files match the published paths', async () => {
    const { explicit, invoke } = await fixture(true);
    const docs = await invoke('/api/documentation');
    expect(docs.setHeader).toHaveBeenCalledWith('X-Source-Root', encodeURIComponent(explicit));
    const source = await invoke('/api/entity-source', {
      path: 'src/file.ts',
      name: 'answer',
      fromLine: '1',
    });
    expect(source.json).toHaveBeenCalledWith({ code: 'export const answer = "explicit";' });
  });
});
