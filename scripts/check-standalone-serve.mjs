/* global fetch */
// Проверка изолированной поставки. Службы центра не требуют живой модели
// или публикации для /api/health. Никакие обращения к участнику не выполняются.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import console from 'node:console';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';

const bin = resolve(process.argv[2] || 'node_modules/cognidoc', 'bin/serve.cjs');
const root = mkdtempSync(join(tmpdir(), 'cognidoc-serve-'));
const one = join(root, 'центр 1');
const two = join(root, 'центр 2');
const host = '127.0.0.1';
const env = { ...process.env };
for (const key of Object.keys(env)) if (/^(COGNIDOC_|RAG_)/i.test(key)) delete env[key];
function run(cwd, ...args) {
  return execFileSync(process.execPath, [bin, ...args], {
    cwd,
    env,
    timeout: 30000,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
  });
}
function configure(cwd, api, web = '') {
  mkdirSync(cwd, { recursive: true });
  writeFileSync(
    join(cwd, 'cognidoc.config.mjs'),
    `export default {world:true, universe:process.env.COGNIDOC_UNIVERSE, galaxies:[{galaxyName:'one',url:'http://127.0.0.1:12345'}]}`,
  );
  const ports = 'COGNIDOC_RAG_PORT=' + api + '\nCOGNIDOC_WEB_PORT=' + web + '\n';
  writeFileSync(
    join(cwd, '.env'),
    'COGNIDOC_UNIVERSE=test\n' + (cwd === one ? ports : 'COGNIDOC_RAG_PORT=invalid\n'),
  );
  if (cwd === two) writeFileSync(join(cwd, '.env.cognidoc'), ports);
}
async function health(port) {
  const response = await fetch('http://' + host + ':' + port + '/api/health');
  assert.equal(response.status, 200);
  assert.equal((await response.json()).world, true);
}

// Отдельный веб-клиент должен видеть те же порты, что и фоновый процесс.
async function checkWeb(cwd, port) {
  const child = spawn(process.execPath, [join(dirname(bin), 'web.cjs')], {
    cwd,
    env,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'inherit'],
    timeout: 20000,
  });
  const exit = once(child, 'exit');
  try {
    const [ready] = await Promise.race([once(child.stdout, 'data'), exit]);
    assert.ok(String(ready).includes('http://' + host + ':' + port));
    await health(port);
  } finally {
    child.kill();
    await exit;
  }
}

const reservations = await Promise.all(
  [1, 2, 3].map(async () => {
    const probe = createServer().listen(0, host);
    await once(probe, 'listening');
    return probe;
  }),
);
const [api, web, another] = reservations.map((server) => server.address().port);
await Promise.all(reservations.map((server) => new Promise((resolve) => server.close(resolve))));
try {
  configure(one, api, web);
  configure(two, another, web);
  const result = run(one);
  assert.ok(result.includes('http://' + host + ':' + web));
  await health(api);
  await health(web);
  const pid = /PID (\d+)/.exec(result)?.[1];
  assert.ok(pid);
  assert.ok(run(one).includes('PID ' + pid + ')'));
  // Ошибка второго listen не должна оставить первый порт занятым.
  assert.throws(() => run(two), /EADDRINUSE/);
  await health(web);
  configure(two, another);
  assert.ok(run(two).includes('http://' + host + ':' + another));
  await health(another);
  run(one, '--stop');
  await health(another);
  await assert.rejects(health(api));
  await assert.rejects(health(web));
  configure(two, another, web);
  await checkWeb(two, web);
  run(two, '--stop');
  await assert.rejects(health(another));
  console.log('cognidoc-serve OK: detached, ports, repeated start, isolation, stop');
} finally {
  for (const cwd of [one, two]) run(cwd, '--stop');
  rmSync(root, { recursive: true, force: true });
}
