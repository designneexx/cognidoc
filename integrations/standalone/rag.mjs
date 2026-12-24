#!/usr/bin/env node
// У cognidoc-rag остаётся собственный CLI. Только cognidoc-serve запускает
// фоновый процесс с одноразовым IPC до подтверждения обоих listen().
import console from 'node:console';
import { once } from 'node:events';
import { createServer as http } from 'node:http';
import { createServer as controlServer } from 'node:net';
import process from 'node:process';
import { setTimeout } from 'node:timers';
import { URL } from 'node:url';

const host = '127.0.0.1';

async function start({ api, web, pipe }) {
  const info = { api, web, pid: process.pid };
  const servers = [];
  let ready = false;
  let stopping = false;
  const control = controlServer((socket) => {
    socket.setTimeout(5000, () => socket.destroy());
    socket.on('error', () => socket.destroy());
    socket.setEncoding('utf8');
    let command = '';
    function receive(chunk) {
      command += chunk;
      if (command.length > 8) return socket.destroy();
      if (!command.endsWith('\n')) return;
      socket.off('data', receive);
      if (!ready || stopping)
        return socket.end(JSON.stringify({ error: 'Сервисы запускаются или останавливаются' }));
      if (command === 'stop\n') {
        socket.setTimeout(0);
        stop(socket);
      } else socket.end(JSON.stringify(info));
    }
    socket.on('data', receive);
  });

  function stop(socket) {
    if (stopping) return;
    stopping = true;
    control.close();
    const done = () => {
      if (socket && !socket.destroyed) {
        socket.end(JSON.stringify({ stopped: true }), () => process.exit(0));
      } else process.exit(0);
    };
    // Дать текущим запросам завершиться, но не ждать бесконечного SSE.
    setTimeout(() => process.exit(0), 8000).unref();
    setTimeout(() => servers.forEach((server) => server.closeAllConnections()), 5000).unref();
    Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve)))).then(
      done,
    );
  }

  control.listen(pipe);
  await once(control, 'listening');
  const { loadProjectConfig } = await import('@cognidoc/config');
  const { createApp } = await import('../../packages/rag/src/server.ts');
  const { settings } = await loadProjectConfig({ start: process.cwd() });
  const app = await createApp(process.cwd(), settings.rag, settings.core ?? {}, settings);

  async function listen(server, port) {
    servers.push(server);
    server.listen(port, host);
    await once(server, 'listening');
  }
  await listen(http(app), api);
  if (web) {
    const { createWebServer } = await import('../../packages/web-docs/bin/web-server.mjs');
    await listen(createWebServer(web, new URL('http://' + host + ':' + api)), web);
  }
  ready = true;
  for (const event of ['SIGINT', 'SIGTERM']) process.once(event, () => stop());
  console.log(new Date().toISOString(), 'Cognidoc запущен', info);
  process.send(info, () => process.disconnect());
}

if (process.argv[2] === '--background' && process.send) {
  process.once('message', (options) => {
    start(options).catch((error) => {
      console.error(new Date().toISOString(), error.message);
      process.send({ error: error.message }, () => process.exit(1));
    });
  });
} else {
  import('../../packages/rag/src/bin.ts');
}
