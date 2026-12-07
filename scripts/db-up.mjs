#!/usr/bin/env node
/**
 * PostgreSQL + pgvector для индекса документации.
 *
 * Образ поднимается именно с pgvector: официальный `postgres` расширения
 * не содержит, и первый же `CREATE EXTENSION vector` падает — а выглядит это
 * как ошибка прав, а не как неверный образ. Поэтому версия проверяется здесь,
 * до запуска контейнера.
 *
 * Порт по умолчанию 5433, а не 5432: рядом обычно уже стоит локальная база
 * или другой контейнер, и занятый порт даёт «connection refused», которое
 * легко принять за сломанный пароль.
 *
 * Скрипт идемпотентен: повторный запуск переиспользует живой контейнер,
 * остановленный — поднимает, отсутствующий — создаёт.
 */

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const IMAGE = 'pgvector/pgvector:pg18';
const CONTAINER = 'cognidoc-pgvector';
const USER = 'postgres';
/** Пароль по умолчанию — только если в `.env` ещё нет адреса базы. */
const DEFAULT_PASSWORD = 'postgres';
const DATABASE = 'postgres';

/** Порт наружу: 5433, чтобы не спорить с локальным PostgreSQL. */
const PORT = process.env.COGNIDOC_DB_PORT?.trim() || '5433';

const ROOT = join(fileURLToPath(new URL('..', import.meta.url)));

/**
 * Адрес базы из `.env`, если он там уже есть.
 *
 * Пароль контейнера обязан совпадать с тем, что записано в `.env`: человек
 * подключается именно по этому адресу, и расхождение даёт «password
 * authentication failed» при полностью живой базе. Проверено на себе:
 * скрипт поднял контейнер со своим паролем, а прогон ходил по адресу из
 * `.env` и не мог подключиться.
 */
function existingUrl() {
  try {
    const text = readFileSync(join(ROOT, '.env'), 'utf8');
    const row = text.split('\n').find((line) => line.trim().startsWith('COGNIDOC_DATABASE_URL='));

    return row?.slice('COGNIDOC_DATABASE_URL='.length).trim() || undefined;
  } catch {
    return undefined;
  }
}

function credentials() {
  const url = existingUrl();
  if (!url) {
    return {
      user: USER,
      password: DEFAULT_PASSWORD,
      database: DATABASE,
      port: PORT,
      url: undefined,
    };
  }

  const parsed = new URL(url);

  return {
    user: decodeURIComponent(parsed.username) || USER,
    password: decodeURIComponent(parsed.password) || DEFAULT_PASSWORD,
    database: parsed.pathname.replace(/^\//, '') || DATABASE,
    port: parsed.port || PORT,
    url,
  };
}

const CREDENTIALS = credentials();

const run = (command, args, options = {}) =>
  execFileSync(command, args, { encoding: 'utf8', stdio: 'pipe', ...options }).trim();

/** Docker не запущен — это не ошибка проекта, и сообщение должно отличать одно от другого. */
function assertDocker() {
  try {
    run('docker', ['version', '--format', '{{.Server.Version}}']);
    return;
  } catch {
    throw new Error(
      'Docker не отвечает. Запустите Docker Desktop и повторите: сбой здесь означает ' +
        'не «сломанную базу», а отсутствующий демон.',
    );
  }
}

/** Состояние контейнера: нет / остановлен / работает. */
function containerState() {
  const found = run('docker', [
    'ps',
    '-a',
    '--filter',
    `name=^${CONTAINER}$`,
    '--format',
    '{{.State}}',
  ]);

  return found === '' ? 'missing' : found;
}

function pullImage() {
  const images = run('docker', ['images', '--format', '{{.Repository}}:{{.Tag}}']);
  if (images.split('\n').includes(IMAGE)) return;

  console.log(`· скачиваю образ ${IMAGE} (в нём pgvector, без него индекс не создать)`);
  execFileSync('docker', ['pull', IMAGE], { stdio: 'inherit' });
}

function createContainer() {
  console.log(`· создаю контейнер ${CONTAINER} на порту ${CREDENTIALS.port}`);
  run('docker', [
    'run',
    '-d',
    '--name',
    CONTAINER,
    '-e',
    `POSTGRES_PASSWORD=${CREDENTIALS.password}`,
    '-e',
    `POSTGRES_USER=${CREDENTIALS.user}`,
    '-e',
    `POSTGRES_DB=${CREDENTIALS.database}`,
    '-p',
    `${CREDENTIALS.port}:5432`,
    IMAGE,
  ]);
}

/** Ждём готовности: `pg_isready` отвечает раньше, чем база принимает пароль. */
function waitReady(attempts = 30) {
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      run('docker', [
        'exec',
        CONTAINER,
        'pg_isready',
        '-U',
        CREDENTIALS.user,
        '-d',
        CREDENTIALS.database,
      ]);
      return;
    } catch {
      execFileSync(process.execPath, ['-e', 'setTimeout(() => {}, 1000)']);
    }
  }

  throw new Error(
    `контейнер ${CONTAINER} не стал готовым за ${attempts} секунд — смотрите docker logs`,
  );
}

function ensureVectorExtension() {
  run('docker', [
    'exec',
    CONTAINER,
    'psql',
    '-U',
    CREDENTIALS.user,
    '-d',
    CREDENTIALS.database,
    '-c',
    'CREATE EXTENSION IF NOT EXISTS vector',
  ]);
}

/**
 * Адрес, по которому будет подключаться прогон.
 *
 * Если в `.env` он уже есть — берётся оттуда слово в слово: менять его
 * значило бы разойтись с тем, что человек видит в файле.
 */
const DATABASE_URL =
  CREDENTIALS.url ??
  `postgresql://${CREDENTIALS.user}:${CREDENTIALS.password}@localhost:${CREDENTIALS.port}/${CREDENTIALS.database}`;

/**
 * Дописать переменную в `.env`, если её там нет.
 *
 * Только дописывание и только при отсутствии ключа: файл не в git, копии нет,
 * и перезапись стирает чужие секреты безвозвратно. Если ключ уже есть,
 * но указывает на другой адрес — сообщаем, а не правим: это решение человека.
 */
function ensureEnv() {
  const path = join(ROOT, '.env');
  let text = '';

  try {
    text = readFileSync(path, 'utf8');
  } catch {
    console.log(`⚠ .env не найден: задайте COGNIDOC_DATABASE_URL=${DATABASE_URL}`);
    return;
  }

  const current = text
    .split('\n')
    .find((line) => line.trim().startsWith('COGNIDOC_DATABASE_URL='))
    ?.slice('COGNIDOC_DATABASE_URL='.length)
    .trim();

  if (current === DATABASE_URL) return;

  if (current) {
    console.log(`⚠ в .env уже есть COGNIDOC_DATABASE_URL: ${current}`);
    console.log(`  скрипт его не меняет. Ожидаемый адрес: ${DATABASE_URL}`);
    return;
  }

  const addition = `COGNIDOC_DATABASE_URL=${DATABASE_URL}\n`;
  // Без завершающего перевода строка склеилась бы с соседней.
  const prefix = text.length > 0 && !text.endsWith('\n') ? '\n' : '';
  execFileSync(process.execPath, [
    '-e',
    `require('node:fs').appendFileSync(${JSON.stringify(path)}, ${JSON.stringify(prefix + addition)})`,
  ]);
  console.log('· в .env дописана строка COGNIDOC_DATABASE_URL');
}

function main() {
  assertDocker();

  const state = containerState();

  if (state === 'running') {
    console.log(`· контейнер ${CONTAINER} уже работает`);
  } else if (state === 'missing') {
    pullImage();
    createContainer();
  } else {
    console.log(`· контейнер ${CONTAINER} остановлен — поднимаю`);
    run('docker', ['start', CONTAINER]);
  }

  waitReady();
  ensureVectorExtension();
  ensureEnv();

  console.log('');
  console.log(`база готова: ${DATABASE_URL}`);
  console.log('дальше: npm run docs:index');
}

try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
