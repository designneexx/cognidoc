#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { config } from 'dotenv';

config({ quiet: true });
const api = Number(process.env.COGNIDOC_RAG_PORT);
const web = Number(process.env.COGNIDOC_WEB_PORT || 0);
const valid = (port) => Number.isInteger(port) && port > 0 && port <= 65535;
if (!valid(api) || (web !== 0 && (!valid(web) || api === web))) {
  console.error('Укажите COGNIDOC_RAG_PORT и при необходимости отдельный COGNIDOC_WEB_PORT в .env');
  process.exitCode = 1;
} else {
  const children = new Set();
  let stopping = false;
  function stop(code) {
    if (stopping) return;
    stopping = true;
    process.exitCode = code;
    for (const child of children) child.kill();
  }
  function run(name, args) {
    const child = spawn(process.execPath, [join(__dirname, name), ...args], { stdio: 'inherit' });
    children.add(child);
    child.once('error', (error) => {
      console.error(error.message);
      stop(1);
    });
    child.once('exit', (code) => {
      children.delete(child);
      stop(code ?? 1);
    });
  }
  for (const event of ['SIGTERM', 'SIGINT']) process.once(event, () => stop(0));
  run('rag.cjs', ['serve', '--dir', '.', '--port', String(api)]);
  if (web) run('cognidoc-web.mjs', ['--port', String(web), '--api', 'http://127.0.0.1:' + api]);
}
