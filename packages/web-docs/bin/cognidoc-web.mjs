#!/usr/bin/env node
import console from 'node:console';
import process from 'node:process';
import { URL } from 'node:url';
import { parseArgs } from 'node:util';
import { createWebServer } from './web-server.mjs';

const usage = 'cognidoc-web --port 5061 --api http://127.0.0.1:4461';
const host = '127.0.0.1';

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
    const server = createWebServer(port, api);
    server.on('error', (error) => {
      console.error(error.message);
      process.exitCode = 1;
    });
    server.listen(port, host, () => console.log(`http://${host}:${port} → ${api.origin}`));
  }
} catch (error) {
  console.error(error.message + '\n' + usage);
  process.exitCode = 1;
}
