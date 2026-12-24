#!/usr/bin/env node
import { createReadStream, readdirSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const usage = 'cognidoc-web --port 5061 --api http://127.0.0.1:4461';
const host = '127.0.0.1';
const dist = fileURLToPath(new URL('../dist/', import.meta.url));
const mime = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

function proxy(req, res, api) {
  const upstream = request(
    api,
    { method: req.method, path: req.url, headers: { ...req.headers, host: api.host } },
    (reply) => {
      res.writeHead(reply.statusCode, reply.headers);
      res.flushHeaders();
      reply.on('error', () => res.destroy());
      reply.pipe(res);
    },
  );
  upstream.on('error', () => {
    if (res.headersSent) res.destroy();
    else res.writeHead(502).end('RAG unavailable');
  });
  // Закрытие страницы должно прервать и ещё не начавшийся ответ, и SSE-поток.
  res.on('close', () => upstream.destroy());
  req.pipe(upstream);
}

function start(port, api) {
  // Путь из запроса служит только ключом. Файлы берём из поставки Vite.
  const files = new Map();
  for (const entry of readdirSync(join(dist, 'assets'), { withFileTypes: true })) {
    if (entry.isFile() && mime[extname(entry.name)]) {
      files.set('/assets/' + entry.name, join(dist, 'assets', entry.name));
    }
  }
  const server = createServer((req, res) => {
    if (![host + ':' + port, 'localhost:' + port].includes(req.headers.host)) {
      return res.writeHead(403).end();
    }
    const path = req.url.split('?')[0];
    if (/^\/(?:api|build)(?:\/|$)/.test(path)) {
      if (req.headers.origin && req.headers.origin !== 'http://' + req.headers.host) {
        return res.writeHead(403).end();
      }
      return proxy(req, res, api);
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return res.writeHead(405, { Allow: 'GET, HEAD' }).end();
    }
    // В том числе старые закладки, которые WikiRoutes перенаправляет в чат.
    const route =
      path === '/' ||
      path === '/world/visualization' ||
      path === '/index.html' ||
      /^\/(?:ask|visualization|category|page|galaxy|project)(?:\/|$)/.test(path) ||
      (!path.startsWith('/assets/') && req.headers.accept?.includes('text/html'));
    const file = route ? join(dist, 'index.html') : files.get(path);
    if (!file) return res.writeHead(404).end();
    res.setHeader('Content-Type', mime[extname(file)]);
    res.setHeader('Cache-Control', route ? 'no-cache' : 'public, max-age=31536000, immutable');
    if (req.method === 'HEAD') return res.end();
    const stream = createReadStream(file);
    stream.on('error', () => res.destroy());
    res.on('close', () => stream.destroy());
    stream.pipe(res);
  });
  server.on('error', (error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
  server.listen(port, host, () => console.log(`http://${host}:${port} → ${api.origin}`));
}

try {
  const { values } = parseArgs({
    options: { port: { type: 'string' }, api: { type: 'string' }, help: { type: 'boolean' } },
  });
  if (values.help) {
    console.log(usage);
  } else {
    const port = Number(values.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('Укажите порт фронта');
    const api = new URL(values.api);
    if (
      api.protocol !== 'http:' ||
      ![host, 'localhost'].includes(api.hostname) ||
      api.href !== api.origin + '/' ||
      Number(api.port || 80) === port
    ) {
      throw Error('Укажите HTTP-адрес локального RAG на отдельном порту');
    }
    start(port, api);
  }
} catch (error) {
  console.error(error.message + '\n' + usage);
  process.exitCode = 1;
}
