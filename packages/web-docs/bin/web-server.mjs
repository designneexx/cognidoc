import { createReadStream, readdirSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { extname, join } from 'node:path';
import { fileURLToPath, URL } from 'node:url';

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

export function createWebServer(port, api) {
  // Путь из запроса служит только ключом. Файлы берём из поставки Vite.
  const files = new Map();
  for (const entry of readdirSync(join(dist, 'assets'), { withFileTypes: true })) {
    if (entry.isFile() && mime[extname(entry.name)]) {
      files.set('/assets/' + entry.name, join(dist, 'assets', entry.name));
    }
  }
  return createServer((req, res) => {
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
      path === '/anomalies' ||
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
}
