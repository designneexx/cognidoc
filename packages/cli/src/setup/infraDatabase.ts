import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import pg from 'pg';
import { isPortFree } from './infraNetwork';

type Status = { ok: boolean; reachable: boolean; message: string; authFailed?: boolean };

function parseDatabase(input: string) {
  const url = new URL(input);
  if (
    !['postgres:', 'postgresql:'].includes(url.protocol) ||
    !url.hostname ||
    !url.pathname.slice(1)
  )
    throw Error();
  return url;
}

/** Диагностика не создаёт схему, таблицы и расширения в пользовательской БД. */
export async function probeDatabase(url: string, semantic: boolean): Promise<Status> {
  let connection: pg.Client;
  try {
    parseDatabase(url);
    connection = new pg.Client({
      connectionString: url,
      connectionTimeoutMillis: 3500,
      query_timeout: 3500,
      application_name: 'cognidoc-doctor',
    });
  } catch {
    return { ok: false, reachable: false, message: 'Проверьте формат COGNIDOC_DATABASE_URL.' };
  }
  const fail = (message: string, reachable = true) => ({ ok: false, reachable, message });
  let connected = false;
  try {
    await connection.connect();
    connected = true;
    const { rows } = await connection.query(`
      SELECT 1 AS ping, current_setting('transaction_read_only') = 'off' AS writable,
        has_schema_privilege(current_schema(), 'USAGE') AND
        has_schema_privilege(current_schema(), 'CREATE') AS access`);
    if (!rows[0]?.writable || !rows[0]?.access)
      return fail(
        'PostgreSQL доступен, но для публикации нужны запись, USAGE и CREATE в текущей схеме.',
      );
    if (semantic) {
      const {
        rows: [info],
      } = await connection.query(`
        SELECT to_regtype('vector') IS NOT NULL AS installed,
          EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'vector') AS available,
          current_setting('is_superuser') = 'on' AS admin`);
      if (!info.installed) {
        if (!info.available)
          return fail(
            'Для семантического поиска установите pgvector или выберите лексический поиск.',
          );
        if (!info.admin)
          return fail('Попросите администратора выполнить CREATE EXTENSION vector в этой базе.');
        return {
          ok: true,
          reachable: true,
          message: 'PostgreSQL доступен. RAG включит pgvector при подготовке индекса.',
        };
      }
    }
    return {
      ok: true,
      reachable: true,
      message: semantic ? 'PostgreSQL и pgvector доступны.' : 'PostgreSQL доступен.',
    };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === '28P01' || code === '28000')
      return {
        ...fail('PostgreSQL отклонил вход. Проверьте пользователя и пароль.'),
        authFailed: true,
      };
    if (code === '3D000') return fail('PostgreSQL доступен, указанная база данных не существует.');
    if (code === '42501') return fail('PostgreSQL отклонил доступ. Проверьте права пользователя.');
    return fail(
      connected
        ? 'PostgreSQL не выполнил проверочный запрос.'
        : 'Нет подключения к PostgreSQL. Проверьте адрес и порт.',
      connected,
    );
  } finally {
    await connection.end().catch(() => {});
  }
}

const image = 'pgvector/pgvector:pg18';
const label = 'org.cognidoc.postgres-port';
const initLabel = 'org.cognidoc.postgres-init';
const exec = promisify(execFile);

async function docker(args: string[], extra?: NodeJS.ProcessEnv, timeout = 10000) {
  try {
    const { stdout } = await exec('docker', args, {
      windowsHide: true,
      env: extra ? { ...process.env, ...extra } : process.env,
      timeout,
    });
    return stdout.trim();
  } catch {
    // В исключении дочернего процесса есть команда и весь stderr.
    throw Error(
      'Ошибка docker ' + args[0] + '. Проверьте Docker Engine и доступ к образу ' + image + '.',
    );
  }
}

export async function dockerAvailable(): Promise<boolean> {
  try {
    const endpoint =
      (!process.env.DOCKER_CONTEXT && process.env.DOCKER_HOST) ||
      (await docker(['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}']));
    if (!/^(?:npipe|unix):\/\/|^tcp:\/\/(?:127\.0\.0\.1|localhost):\d+$/.test(endpoint))
      return false;
    return !!(await docker(['version', '--format', '{{.Server.Version}}']));
  } catch {
    return false;
  }
}

function localCredentials(input: string) {
  try {
    const url = parseDatabase(input);
    const port = Number(url.port || 5432);
    if (!['127.0.0.1', 'localhost'].includes(url.hostname) || url.hash || url.search || port < 1)
      throw Error();
    const env = {
      POSTGRES_USER: decodeURIComponent(url.username),
      POSTGRES_PASSWORD: decodeURIComponent(url.password),
      POSTGRES_DB: decodeURIComponent(url.pathname.slice(1)),
    };
    if (Object.values(env).some((value) => !value || /[\r\n\0]/.test(value))) throw Error();
    return { port, env };
  } catch {
    throw Error(
      'Для Docker задайте локальный URL PostgreSQL с именем пользователя, паролем и базой без параметров.',
    );
  }
}

async function inspectResources(port: number) {
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw Error('Порт PostgreSQL должен быть целым числом от 1 до 65535.');
  const name = 'cognidoc-postgres-' + port;
  const volume = name + '-data';
  if (!(await dockerAvailable()))
    throw Error('Запустите локальный Docker Engine и повторите настройку PostgreSQL.');
  const [container, found] = await Promise.all([
    docker(['ps', '-a', '--no-trunc', '--filter', 'name=^/' + name + '$', '--format', '{{.ID}}']),
    docker(['volume', 'ls', '--filter', 'name=^' + volume + '$', '--format', '{{.Name}}']),
  ]);
  return { name, volume, container, hasVolume: found === volume };
}

/** Свободный TCP-порт не исключает ни остановленный контейнер, ни сохранённый том. */
export async function databaseResources(
  port: number,
): Promise<{ container: boolean; volume: boolean }> {
  const { container, hasVolume } = await inspectResources(port);
  return { container: !!container, volume: hasVolume };
}

async function runDatabase(
  url: string,
  action: 'start' | 'setup' | 'fresh' | 'restore',
  semantic: boolean,
) {
  const { port, env } = localCredentials(url);
  const { name, volume, container, hasVolume } = await inspectResources(port);
  if (action === 'restore' && (!hasVolume || container))
    throw Error('Состояние тома ' + volume + ' или контейнера изменилось. Повторите init.');
  if (action === 'fresh' && (container || hasVolume)) {
    const resource = container ? 'контейнер ' + name : 'том ' + volume;
    throw Error('Уже существует ' + resource + '. Для новой БД выберите другой порт.');
  }
  const managed = '{{index .Labels "' + label + '"}}';
  if (container) {
    const state = await docker([
      'container',
      'inspect',
      '--format',
      managed.replace('.Labels', '.Config.Labels') + '|{{.Config.Image}}|{{.State.Running}}',
      container,
    ]);
    const [owner, configuredImage, running] = state.split('|');
    if (owner !== String(port) || configuredImage !== image)
      throw Error('Контейнер ' + name + ' принадлежит другой установке. Выберите другой порт.');
    if (running !== 'true') {
      if (!(await isPortFree(port))) throw Error('Порт PostgreSQL занят. Выберите другой порт.');
      await docker(['start', container], undefined, 30_000);
    }
  } else {
    if (action === 'start')
      throw Error('Контейнер ' + name + ' отсутствует. Повторите cognidoc-gen init.');
    if (!(await isPortFree(port))) throw Error('Порт PostgreSQL занят. Выберите другой порт.');
    if (
      hasVolume &&
      (await docker(['volume', 'inspect', '--format', managed, volume])) !== String(port)
    )
      throw Error('Том ' + volume + ' уже используется. Выберите другой порт.');
    // Docker при совпадении имён подключает готовый том, игнорируя новые метки.
    // Проверяем свою метку после резервирования тома контейнером, до старта СУБД.
    const id = randomUUID();
    const mount = [
      'type=volume',
      'source=' + volume,
      'target=/var/lib/postgresql',
      'volume-nocopy',
      ...(!hasVolume
        ? ['volume-label=' + label + '=' + port, 'volume-label=' + initLabel + '=' + id]
        : []),
    ].join(',');
    // Docker получает значения переменных через окружение, не в аргументах процесса.
    const created = await docker(
      [
        'create',
        '--pull',
        'missing',
        '--name',
        name,
        '--label',
        label + '=' + port,
        '--publish',
        '127.0.0.1:' + port + ':5432',
        '--mount',
        mount,
        ...Object.keys(env).flatMap((key) => ['--env', key]),
        image,
      ],
      env,
      300_000,
    );
    try {
      const check = hasVolume ? managed : '{{index .Labels "' + initLabel + '"}}';
      const owner = await docker(['volume', 'inspect', '--format', check, volume]);
      if (owner !== (hasVolume ? String(port) : id))
        throw Error('Том ' + volume + ' изменился во время настройки. Выберите другой порт.');
    } catch (error) {
      // Снимаем резерв только с созданного нами контейнера. Содержимое тома сохраняется.
      await docker(['rm', created]).catch(() => {});
      throw error;
    }
    await docker(['start', created], undefined, 30_000);
  }
  const deadline = Date.now() + 45_000;
  do {
    const status = await probeDatabase(url, semantic);
    if (status.ok) return;
    if (status.authFailed && hasVolume)
      throw Error(
        status.message +
          ' Том ' +
          volume +
          ' сохранил прежние данные. Пересоздание контейнера не меняет пароль. Укажите действующие реквизиты или выберите другой порт для новой БД.',
      );
    if (status.reachable) throw Error(status.message);
    await sleep(650);
  } while (Date.now() < deadline);
  throw Error('PostgreSQL не ответил за 45 секунд. Проверьте docker logs ' + name + '.');
}

export function setupDatabase(url: string, semantic = true, fresh = false): Promise<void> {
  return runDatabase(url, fresh ? 'fresh' : 'setup', semantic);
}

export function restoreDatabase(url: string, semantic: boolean): Promise<void> {
  return runDatabase(url, 'restore', semantic);
}

/** При следующем запуске не создаём новую БД вместо исчезнувшей. */
export function startDatabase(url: string, semantic = true): Promise<void> {
  return runDatabase(url, 'start', semantic);
}
