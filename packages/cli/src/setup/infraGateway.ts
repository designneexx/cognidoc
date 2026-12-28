import { fork, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  copyFileSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { connect } from 'node:net';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type { GatewayOptions } from './infra';
import { gatewayOrigin, isPortFree } from './infraNetwork';

const runtime = ['server.mjs', 'config.mjs', 'gateway.mjs', 'sse.mjs'];
const template = [
  ...runtime,
  'upstream.mjs',
  '.env.example',
  'package.json',
  'README.md',
  'test/gateway.mjs',
];
const marker = '.cognidoc-gateway';

/** Команда info из server.mjs работает и у ранее установленных шлюзов.
 * Канал привязан к каталогу, поэтому новый свободный HTTP-порт не означает,
 * что настройки можно перезаписать. Никаких команд остановки не отправляем. */
export async function runningGatewayPort(dir: string): Promise<number | undefined> {
  if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return;
  const root = realpathSync(dir);
  const windows = process.platform === 'win32';
  const pipe = windows
    ? '\\\\.\\pipe\\cognidoc-gateway-' +
      createHash('sha256').update(homedir()).update(root.toLowerCase()).digest('hex')
    : join(root, '.cognidoc-gateway.sock');
  if (!windows && !lstatSync(pipe, { throwIfNoEntry: false })?.isSocket()) return;
  return new Promise((resolve, reject) => {
    const socket = connect(pipe);
    const invalid = () => Error('Не удалось проверить фоновый шлюз в папке ' + root);
    let reply = '';
    socket.setTimeout(3000, () => socket.destroy(invalid()));
    socket.once('connect', () => socket.write('info'));
    socket.on('data', (chunk) => {
      reply += chunk.toString();
      if (!/^\d{1,5}$/.test(reply)) socket.destroy(invalid());
    });
    socket.once('end', () => {
      const port = Number(reply);
      if (port > 0 && port <= 65535) resolve(port);
      else reject(invalid());
    });
    socket.once('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT' || (!windows && error.code === 'ECONNREFUSED'))
        resolve(undefined);
      else reject(invalid());
    });
  });
}

function runningConflict(dir: string, port: number) {
  return Error(
    'В папке ' +
      dir +
      ' уже работает фоновый шлюз на порту ' +
      port +
      '. Для смены порта или настроек выполните npm run stop в этой папке и повторите настройку.',
  );
}

function regularFile(dir: string, name: string) {
  const file = join(dir, name);
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1))
    throw Error('Для шлюза нужен обычный файл ' + file);
  return stat ? file : undefined;
}

function localFile(dir: string, name: string) {
  const file = regularFile(dir, name);
  return file ? readFileSync(file, 'utf8') : undefined;
}

function signature(dir: string) {
  // upstream.mjs редактируется вручную. Остальные файлы запуска оставляем как в поставке.
  const hash = createHash('sha256');
  for (const name of runtime) hash.update(localFile(dir, name) ?? '');
  return hash.digest('hex');
}

function gatewayFiles(dir: string, templateDir: string) {
  for (const path of [dir, join(dir, 'test')]) {
    mkdirSync(path, { recursive: true });
    if (!lstatSync(path).isDirectory()) throw Error('Папка шлюза не должна быть ссылкой. ' + path);
  }
  // .gitignore не исключает уже отслеживаемые файлы.
  const tracked = spawnSync('git', ['ls-files', '--', '.env'], {
    cwd: dir,
    windowsHide: true,
    encoding: 'utf8',
    env: Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name))),
  });
  if (tracked.stdout?.trim())
    throw Error('Git уже отслеживает ' + join(dir, '.env') + '. Исключите его из индекса Git.');
  const existing = localFile(dir, marker);
  if (existing && existing !== signature(dir))
    throw Error('Изменились файлы запуска шлюза. Проверьте папку ' + dir);
  for (const name of template) {
    const target = localFile(dir, name);
    if (target === undefined)
      copyFileSync(join(templateDir, name), join(dir, name), constants.COPYFILE_EXCL);
    else if (
      !existing &&
      (runtime.includes(name) || name === 'package.json') &&
      target !== localFile(templateDir, name)
    )
      throw Error('В папке шлюза есть другой ' + name + '. Выберите отдельную папку.');
  }
  const ignore = localFile(dir, '.gitignore') ?? '';
  const entries = [
    '/.env',
    '/gateway.log',
    '/.cognidoc-gateway.sock',
    '/' + marker,
    '/node_modules/',
  ];
  const missing = entries.filter((entry) => !ignore.split(/\r?\n/).includes(entry));
  if (missing.length)
    writeFileSync(
      join(dir, '.gitignore'),
      (ignore && !ignore.endsWith('\n') ? '\n' : '') + missing.join('\n') + '\n',
      { flag: 'a' },
    );
  if (existing === undefined) writeFileSync(join(dir, marker), signature(dir), { flag: 'wx' });
}

function gatewayValues(previous: string) {
  const previousValues = new Map<string, string>();
  for (const line of previous.split(/\r?\n/)) {
    const match = /^\s*([A-Z][A-Z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (match) previousValues.set(match[1], match[2].trim().replace(/^(['"])(.*)\1$/, '$2'));
  }
  return previousValues;
}

/** Для меню достаточно порта и признака совместимости. Ключ не возвращается. */
export function savedGateway(
  dir: string,
  options: GatewayOptions,
): {
  port: number | undefined;
  hasKey: boolean;
  canKeepKey: boolean;
} {
  const values = gatewayValues(localFile(dir, '.env') ?? '');
  const port = Number(values.get('GATEWAY_PORT') ?? 3031);
  const hasKey = !!values.get('GATEWAY_API_KEY')?.trim();
  return {
    port: Number.isInteger(port) && port > 0 && port <= 65535 ? port : undefined,
    hasKey,
    canKeepKey:
      hasKey &&
      values.get('GATEWAY_UPSTREAM_URL') === options.upstream &&
      (values.get('GATEWAY_EMBEDDING_URL') ?? '') === (options.embeddingUrl ?? ''),
  };
}

function configure(previous: string, options: GatewayOptions, port: number) {
  const values = new Map<string, string>();
  const previousValues = gatewayValues(previous);
  const set = (key: string, value?: string | number) => {
    if (value === undefined) return;
    if (/[\r\n\0]/.test(String(value)))
      throw Error('Проверьте значение ' + key + ' в настройках шлюза.');
    values.set(key, String(value));
  };
  set('GATEWAY_PORT', port);
  set('GATEWAY_MODEL', options.model);
  set('GATEWAY_MAX_OUTPUT_TOKENS', options.maxOutputTokens);
  set('GATEWAY_UPSTREAM_URL', options.upstream);
  set('GATEWAY_API_KEY', options.key);
  set('GATEWAY_EMBEDDING_URL', options.embeddingUrl);
  set('GATEWAY_EMBEDDING_MODEL', options.embedding?.model);
  set('GATEWAY_EMBEDDING_DIMENSIONS', options.embedding?.dimensions);
  for (const field of ['GATEWAY_UPSTREAM_URL', 'GATEWAY_EMBEDDING_URL']) {
    const value = values.get(field);
    if (!value || options.key !== undefined || !previousValues.get('GATEWAY_API_KEY')) continue;
    if (previousValues.get(field) !== value)
      throw Error(
        'Адрес ' +
          field +
          ' изменился. Укажите ключ заново или оставьте поле ключа пустым для сброса.',
      );
  }
  const seen = new Set<string>();
  const updated = previous.replace(/^[ \t]*([A-Z][A-Z0-9_]*)[ \t]*=.*$/gm, (line, key: string) => {
    if (!values.has(key)) return line;
    seen.add(key);
    return key + '=' + values.get(key);
  });
  const extra = [...values]
    .filter(([key]) => !seen.has(key))
    .map(([key, value]) => key + '=' + value);
  return {
    text: extra.length ? updated.trimEnd() + '\n' + extra.join('\n') + '\n' : updated,
    upstream: options.upstream ?? previousValues.get('GATEWAY_UPSTREAM_URL'),
  };
}

export async function setupGateway(
  dir: string,
  templateDir: string,
  options: GatewayOptions,
): Promise<void> {
  const port = Number(gatewayOrigin(options.url).port || 80);
  gatewayFiles(dir, templateDir);
  const saved = localFile(dir, '.env');
  const updated = configure(saved ?? localFile(dir, '.env.example')!, options, port);
  if (saved !== updated.text) {
    const running = await runningGatewayPort(dir);
    if (running) throw runningConflict(dir, running);
    if (!(await isPortFree(port)))
      throw Error(
        'Порт шлюза ' +
          port +
          ' занят. Выберите другой порт. Если запускали шлюз в терминале, остановите его через Ctrl+C.',
      );
    writeFileSync(join(dir, '.env'), updated.text, { mode: 0o600 });
  }
  if (!updated.upstream)
    throw Error(
      'Укажите GATEWAY_UPSTREAM_URL в ' +
        join(dir, '.env') +
        ' и при необходимости измените upstream.mjs. Затем выполните npm run serve.',
    );
  await startGateway(dir);
}

/** У шлюза нет npm-зависимостей. Не наследуем ключи и адреса API из окружения приложения. */
export async function startGateway(dir: string): Promise<void> {
  dir = resolve(dir);
  const saved = lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() && localFile(dir, '.env');
  if (!saved || localFile(dir, marker) !== signature(dir) || !localFile(dir, 'upstream.mjs'))
    throw Error('Проверьте папку шлюза Cognidoc ' + dir);
  const running = await runningGatewayPort(dir);
  if (running) {
    if (running !== Number(gatewayValues(saved).get('GATEWAY_PORT') ?? 3031))
      throw runningConflict(dir, running);
    return;
  }
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) =>
      /^(SystemRoot|USERPROFILE|HOME|TEMP|TMP|NODE_EXTRA_CA_CERTS)$/i.test(name),
    ),
  );
  const log = join(dir, 'gateway.log');
  regularFile(dir, 'gateway.log');
  const fd = openSync(log, 'a', 0o600);
  let child;
  try {
    child = fork(join(dir, 'server.mjs'), ['--background'], {
      cwd: dir,
      windowsHide: true,
      detached: true,
      execArgv: [],
      env,
      stdio: ['ignore', fd, fd, 'ipc'],
    });
  } finally {
    closeSync(fd);
  }
  await new Promise<void>((ready, reject) => {
    const failed = () => {
      clearTimeout(timer);
      reject(
        Error(
          'Не удалось запустить шлюз. Проверьте GATEWAY_PORT и GATEWAY_UPSTREAM_URL в ' +
            join(dir, '.env') +
            '. Журнал ' +
            log,
        ),
      );
    };
    const timer = setTimeout(() => {
      child.kill();
      failed();
    }, 15_000);
    child.once('error', failed);
    child.once('exit', failed);
    child.once('message', (message) => {
      if (message !== 'ready') return failed();
      clearTimeout(timer);
      child.unref();
      ready();
    });
  });
}
