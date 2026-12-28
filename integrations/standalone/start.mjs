#!/usr/bin/env node
import { fork } from 'node:child_process';
import console from 'node:console';
import { createHash } from 'node:crypto';
import { closeSync, lstatSync, mkdirSync, openSync, realpathSync, unlinkSync } from 'node:fs';
import { connect } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { clearTimeout, setTimeout } from 'node:timers';
import { fileURLToPath, URL } from 'node:url';
import { parseArgs } from 'node:util';
import { loadProjectEnv } from '@cognidoc/config';
import { resumeServices } from '../../packages/cli/src/setup/managed.ts';

const win = process.platform === 'win32';
const root = realpathSync(process.cwd());
const dir = join(root, '.cognidoc');
const log = join(dir, 'services.log');
// Один локальный канал управления на каталог. Не отправляем сигналы по
// сохранённому PID: после перезагрузки он может принадлежать другой программе.
const id = createHash('sha256').update(homedir()).update(root.toLowerCase()).digest('hex');
const pipe = win ? '\\\\.\\pipe\\cognidoc-' + id : '.cognidoc/serve.sock';
const usage = 'cognidoc-serve [--stop]';

// Обращаемся к уже запущенному экземпляру только по явной команде.
function request(stop) {
  return new Promise((resolve, reject) => {
    const socket = connect(pipe);
    socket.setTimeout(10000, () => socket.destroy(Error('Сервис не ответил за 10 секунд')));
    // Windows named pipes закрываются в обе стороны при socket.end().
    socket.once('connect', () => socket.write(stop ? 'stop\n' : 'info\n'));
    let response = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => {
      response += chunk;
    });
    socket.once('end', () => {
      try {
        const result = JSON.parse(response);
        if (result.error) reject(Error(result.error));
        else resolve(result);
      } catch {
        reject(Error('Сервис не подтвердил выполнение команды'));
      }
    });
    socket.once('error', (error) => {
      if (error.code === 'ENOENT') return resolve(null);
      if (!win && error.code === 'ECONNREFUSED') {
        // После аварийного выхода на Unix может остаться файл сокета.
        try {
          if (lstatSync(pipe).isSocket()) unlinkSync(pipe);
          return resolve(null);
        } catch (err) {
          if (err.code === 'ENOENT') return resolve(null);
          return reject(err);
        }
      }
      reject(error);
    });
  });
}

function launch(api, web) {
  mkdirSync(dir, { recursive: true });
  const fd = openSync(log, 'a', 0o600);
  let child;
  try {
    child = fork(fileURLToPath(new URL('./rag.cjs', import.meta.url)), ['--background'], {
      detached: true,
      windowsHide: true,
      execArgv: [],
      stdio: ['ignore', fd, fd, 'ipc'],
    });
  } finally {
    closeSync(fd);
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill();
      reject(Error('Нет подтверждения запуска за 120 секунд'));
    }, 120000);
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(Error('Процесс завершился при запуске, код ' + code));
    });
    child.once('message', (message) => {
      clearTimeout(timer);
      if (message.error) return reject(Error(message.error));
      child.unref();
      resolve(message);
    });
    child.send({ api, web, pipe });
  });
}

async function main() {
  const { values } = parseArgs({
    options: {
      stop: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help)
    return console.log(usage + '\nЗапустить в фоне или остановить сервисы текущей папки.');
  const current = await request(values.stop);
  if (values.stop) {
    console.log(
      current?.stopped ? 'Сервисы остановлены.' : 'В этой папке нет запущенных сервисов.',
    );
    return;
  }
  loadProjectEnv(root);
  if (process.env.COGNIDOC_REQUIRE_PUBLICATION === '1') await resumeServices(root, process.env);
  const api = Number(process.env.COGNIDOC_RAG_PORT);
  const web = Number(process.env.COGNIDOC_WEB_PORT || 0);
  const valid = (port) => Number.isInteger(port) && port > 0 && port <= 65535;
  if (!valid(api) || (web !== 0 && (!valid(web) || api === web))) {
    throw Error(
      'Укажите COGNIDOC_RAG_PORT и при необходимости отдельный COGNIDOC_WEB_PORT в .env.cognidoc или .env',
    );
  }
  if (current && (current.api !== api || current.web !== web))
    throw Error('Порты изменились. Выполните cognidoc-serve --stop и повторите запуск.');
  const { pid } = current ?? (await launch(api, web));
  console.log(`[cognidoc] ${current ? 'Уже работает' : 'Запущен в фоне'} (PID ${pid})`);
  console.log('RAG http://127.0.0.1:' + api);
  if (web) console.log('Интерфейс http://127.0.0.1:' + web);
  console.log(
    'Журнал ' + log + '\nОстановить из этой папки — npx --no-install cognidoc-serve --stop',
  );
}

main().catch((error) => {
  console.error('[cognidoc] ' + error.message + '\nЖурнал запуска ' + log);
  process.exitCode = 1;
});
