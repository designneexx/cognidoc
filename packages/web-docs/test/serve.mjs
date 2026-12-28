/* global fetch, AbortController */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import process from 'node:process';
import test from 'node:test';
import { fileURLToPath, URL } from 'node:url';
import { TextDecoder } from 'node:util';

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

test(
  'Сборка работает вне галактики и передаёт поток RAG до отмены',
  { timeout: 15000 },
  async (t) => {
    let closed;
    const api = createServer(async (req, res) => {
      if (req.url === '/api/chat' && req.method === 'POST') {
        let body = '';
        for await (const chunk of req) body += chunk;
        closed = once(res, 'close');
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('data: ' + body + '\n\n');
      } else {
        res.writeHead(404).end(req.url);
      }
    });
    const apiPort = await listen(api);
    t.after(() => {
      api.close();
      api.closeAllConnections();
    });
    const probe = createServer();
    const port = await listen(probe);
    await new Promise((resolve) => probe.close(resolve));
    const base = 'http://127.0.0.1:' + port;
    const bin = fileURLToPath(new URL('../bin/cognidoc-web.mjs', import.meta.url));
    const child = spawn(process.execPath, [
      bin,
      '--api',
      'http://127.0.0.1:' + apiPort,
      '--port',
      String(port),
    ]);
    t.after(() => child.kill());
    await once(child.stdout, 'data');

    const page = await (await fetch(base + '/visualization')).text();
    assert.equal(await (await fetch(base + '/anomalies?galaxy=cars')).text(), page);
    assert.equal(
      await (await fetch(base + '/world/visualization?galaxy=frontend-host')).text(),
      page,
    );
    assert.equal(await (await fetch(base + '/galaxy/frontend-host?file=index.ts')).text(), page);
    assert.equal(await (await fetch(base + '/project/frontend-host?file=index.ts')).text(), page);
    const script = page.match(/src="(\/assets\/[^"]+\.js)"/)?.[1];
    assert.ok(script);
    assert.equal(await (await fetch(base + '/ask/session')).text(), page);
    assert.match((await fetch(base + script)).headers.get('content-type'), /javascript/);
    for (const path of [
      '/package.json',
      '/.env',
      '/assets/missing.js',
      '/assets/..%2fpackage.json',
    ]) {
      assert.equal((await fetch(base + path)).status, 404);
    }
    for (const path of [
      '/build/plan-id',
      '/api/documentation?galaxyName=one',
      '/api/world/overview',
      '/api/world/graph',
      '/api/anomalies?galaxyName=cars',
    ]) {
      const response = await fetch(base + path);
      assert.equal(response.status, 404);
      assert.equal(await response.text(), path);
    }
    const controller = new AbortController();
    const response = await fetch(base + '/api/chat', {
      method: 'POST',
      body: 'вопрос',
      signal: controller.signal,
    });
    assert.equal(response.headers.get('content-type'), 'text/event-stream');
    const chunk = await response.body.getReader().read();
    assert.equal(new TextDecoder().decode(chunk.value), 'data: вопрос\n\n');
    controller.abort();
    await closed;
  },
);
