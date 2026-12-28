import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { createLogger, createServer as createVite } from 'vite';
import { afterEach, expect, it, vi } from 'vitest';
import { ragProxy } from '../../dev/ragProxy';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function listen(server: Server, port = 0) {
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  cleanup.push(() => stop(server));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Нет порта');
  return address.port;
}

async function stop(server: Server) {
  if (!server.listening) return;
  const closed = once(server, 'close');
  server.close();
  server.closeAllConnections();
  await closed;
}

async function frontend(target: string, logger: ReturnType<typeof createLogger>, timeout: number) {
  const vite = await createVite({
    configFile: false,
    customLogger: logger,
    plugins: [ragProxy(target, timeout)],
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  });
  cleanup.push(() => vite.close());
  const port = await listen(createServer(vite.middlewares));
  return (path: string, method = 'GET') =>
    fetch('http://127.0.0.1:' + port + path, { method, signal: AbortSignal.timeout(3000) });
}

function setup() {
  const requests: string[] = [];
  const api = createServer((req, res) => {
    requests.push(req.method + ' ' + req.url);
    res.setHeader('Connection', 'close');
    if (req.url === '/api/health') {
      res.end(JSON.stringify({ status: 'ok' }));
      return;
    }
    res.statusCode = req.url === '/api/chats?chatScope=other' ? 412 : 200;
    res.end('received');
  });
  const logger = createLogger('silent');
  const error = vi.spyOn(logger, 'error');
  const warn = vi.spyOn(logger, 'warn');
  const info = vi.spyOn(logger, 'info');
  return { requests, api, logger, error, warn, info };
}

it('Vite дожидается готовности API и не отправляет в него запросы истории при старте', async () => {
  const { api, requests, logger, error, warn } = setup();
  const probe = createServer((_req, res) => res.writeHead(503).end());
  const port = await listen(probe);
  const started = once(probe, 'request');
  const app = frontend('http://127.0.0.1:' + port, logger, 4000);
  await started;
  await stop(probe);
  await listen(api, port);
  const request = await app;
  expect(requests).toEqual(['GET /api/health']);
  expect((await request('/api/chats?after=3770&chatScope=demo')).status).toBe(200);
  expect((await request('/build/123')).status).toBe(200);
  expect(warn).not.toHaveBeenCalled();
  expect(error).not.toHaveBeenCalled();
});

it('при остановке RAG даёт 503 и одно предупреждение, восстанавливает прокси без повтора записи', async () => {
  const { api, requests, logger, error, warn, info } = setup();
  const port = await listen(api);
  const request = await frontend('http://127.0.0.1:' + port, logger, 4000);
  await stop(api);
  const path = '/api/chats?after=3770&chatScope=private';
  for (const method of ['GET', 'PUT', 'GET']) {
    const response = await request(path, method);
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: expect.stringContaining('RAG') });
  }
  expect(warn).toHaveBeenCalledOnce();
  expect(warn.mock.calls[0]?.[0]).not.toContain('private');
  expect(error).not.toHaveBeenCalled();
  await listen(api, port);
  expect((await request(path)).status).toBe(200);
  expect(info).toHaveBeenCalledWith(expect.stringContaining('восстановлено'));
  expect(requests).toEqual(['GET /api/health', 'GET ' + path]);
  expect((await request('/api/chats?chatScope=other')).status).toBe(412);
  await stop(api);
  expect((await request('/build/123')).status).toBe(503);
  expect(warn).toHaveBeenCalledTimes(2);
});

it('при долгом старте RAG оставляет Vite доступным и сообщает об ожидании', async () => {
  const { api, logger, warn, info } = setup();
  const port = await listen(api);
  await stop(api);
  const request = await frontend('http://127.0.0.1:' + port, logger, 100);
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('VITE_RAG_URL'));
  expect((await request('/api/health')).status).toBe(503);
  expect(warn).toHaveBeenCalledOnce();
  await listen(api, port);
  expect((await request('/api/health')).status).toBe(200);
  expect(info).toHaveBeenCalledWith(expect.stringContaining('восстановлено'));
});
