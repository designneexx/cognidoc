import { fork } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join, resolve, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { workspaceRootId } from '@cognidoc/apply';
import { configIn, projectSettingsSchema, readProjectEnv } from '@cognidoc/config';

declare const __COGNIDOC_STANDALONE__: boolean;

export type Workspace = {
  version: 1;
  universe: string;
  galaxies: { galaxyName: string; dir: string; port: number }[];
};
type Member = Workspace['galaxies'][number];
type Action = 'generate' | 'serve' | 'stop';

function key(dir: string) {
  const path = existsSync(dir) ? realpathSync(dir) : resolve(dir);
  return process.platform === 'win32' ? path.toLowerCase() : path;
}

function validPort(port: number) {
  return Number.isInteger(port) && port > 0 && port <= 65535;
}

/** Манифест можно прочитать до запуска и даже до установки зависимостей участников.
 * Устаревший путь сохраняем для исправления при повторном init. */
export function readWorkspace(dir: string): Workspace | undefined {
  const path = resolve(dir, 'cognidoc.workspace.json');
  let value: Workspace;
  try {
    value = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw new Error('Не удалось прочитать ' + path + '. Проверьте права и формат JSON.');
  }
  if (
    value?.version !== 1 ||
    typeof value.universe !== 'string' ||
    !Array.isArray(value.galaxies) ||
    value.galaxies.length < 1 ||
    value.galaxies.length > 64
  )
    throw new Error('В ' + path + ' нужны version 1, universe и от 1 до 64 галактик.');
  const roots = new Set([key(dir)]);
  const galaxies = value.galaxies.map((item, index) => {
    if (
      typeof item?.galaxyName !== 'string' ||
      typeof item.dir !== 'string' ||
      !item.dir.trim() ||
      win32.parse(item.dir).root ||
      /\p{Cc}/u.test(item.dir) ||
      !validPort(item.port)
    )
      throw new Error(`${path} · запись ${index + 1}. Проверьте имя, относительный путь и порт.`);
    const relative = item.dir.replaceAll('\\', '/');
    const root = key(resolve(dir, relative));
    if (roots.has(root)) throw new Error('Повтор каталога галактики или центра в ' + path);
    roots.add(root);
    return { galaxyName: item.galaxyName.trim(), dir: relative, port: item.port };
  });
  const checked = projectSettingsSchema.safeParse({
    world: true,
    universe: value.universe,
    galaxies: galaxies.map(({ galaxyName, port }) => ({
      galaxyName,
      url: 'http://127.0.0.1:' + port,
    })),
  });
  if (!checked.success) throw new Error(path + ' · ' + checked.error.issues[0]?.message);
  return { version: 1, universe: value.universe.trim(), galaxies };
}

/** В поставке запускаем тот же архив, которым вызван мастер. В режиме разработки
 * используем пакет cognidoc, установленный в выбранный репозиторий. */
function binary(dir: string, action: Action) {
  const name = action === 'generate' ? 'gen.cjs' : 'serve.cjs';
  if (typeof __COGNIDOC_STANDALONE__ !== 'undefined' && __COGNIDOC_STANDALONE__)
    return join(dirname(fileURLToPath(import.meta.url)), name);
  try {
    const entry = createRequire(join(dir, 'package.json')).resolve('cognidoc');
    const bin = dirname(entry);
    if (basename(bin) === 'bin' && basename(entry) === 'config.cjs' && existsSync(join(bin, name)))
      return join(bin, name);
  } catch {
    // Показываем, где не найден автономный пакет.
  }
  throw new Error('В каталоге ' + dir + ' установите автономный npm-пакет cognidoc.');
}

function launch(dir: string, action: Action) {
  // Настройки центра не должны подменить адрес БД, модель или порт участника.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !/^(?:COGNIDOC_|RAG_)/i.test(k)),
  );
  const generate = action === 'generate';
  if (generate) {
    env.COGNIDOC_REQUIRE_PUBLICATION = '1';
    env.COGNIDOC_PUBLICATION_IPC = '1';
  }
  const args = generate
    ? ['generate', '--dir', '.', '--mode', 'fast']
    : action === 'stop'
      ? ['--stop']
      : [];
  const entry = binary(dir, action);
  return new Promise<void>((success, fail) => {
    let published = false;
    const child = fork(entry, args, {
      cwd: dir,
      env,
      execArgv: [],
      windowsHide: true,
      stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    });
    child.on('message', (message) => {
      if (
        message &&
        typeof message === 'object' &&
        'type' in message &&
        message.type === 'cognidoc:published'
      )
        published = true;
    });
    child.once('error', fail);
    child.once('close', (code, signal) => {
      if (signal) fail(new Error('Процесс остановлен сигналом ' + signal));
      else if (code !== 0) fail(new Error('Код завершения процесса ' + code));
      else if (generate && !published)
        fail(
          new Error('Генератор не подтвердил публикацию в PostgreSQL. Проверьте версию пакета.'),
        );
      else success();
    });
  });
}

async function checkApi(port: number, path: string) {
  const url = 'http://127.0.0.1:' + port + path;
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(30_000), redirect: 'error' });
    if (!response.ok) throw new Error();
    return await response.json();
  } catch {
    throw new Error('Не удалось проверить ' + url + '. См. .cognidoc/services.log');
  }
}

async function checkOverview(port: number, world: Workspace) {
  const overview = await checkApi(port, '/api/world/overview');
  if (
    overview?.universe !== world.universe ||
    !Array.isArray(overview?.galaxies) ||
    overview.galaxies.length !== world.galaxies.length
  )
    throw new Error(
      'Центр сообщил другой состав вселенной. Проверьте конфиг и перезапустите центр.',
    );
  const missing = world.galaxies.filter(
    ({ galaxyName }) =>
      !overview.galaxies.some(
        (row: { galaxyName?: string; generation?: string; error?: string }) =>
          row?.galaxyName === galaxyName && row.generation && !row.error,
      ),
  );
  if (missing.length || overview.partial)
    throw new Error(
      'Центр получил неполную документацию. Проверьте галактики ' +
        missing.map((g) => g.galaxyName).join(', '),
    );
  console.log(`Подключено галактик · ${world.galaxies.length} из ${world.galaxies.length}`);
}

async function execute(dir: string, action: Action, world?: Workspace, member?: Member) {
  const env = readProjectEnv(dir, {});
  const port = Number(env.COGNIDOC_RAG_PORT);
  if (
    world &&
    (env.COGNIDOC_UNIVERSE !== world.universe ||
      (member && env.COGNIDOC_GALAXY !== member.galaxyName))
  )
    throw new Error('Окружение в ' + dir + ' не совпадает с составом вселенной. Повторите init.');
  if (action !== 'stop') {
    if (!configIn(dir)) throw new Error('В ' + dir + ' отсутствует cognidoc.config.*');
    if ((action === 'serve' && !validPort(port)) || (member && port !== member.port))
      throw new Error('Проверьте COGNIDOC_RAG_PORT в ' + dir);
  }
  await launch(dir, action);
  if (action !== 'serve') return;
  if (world && !member) return checkOverview(port, world);
  const health = await checkApi(port, '/api/health');
  if (
    health?.status !== 'ok' ||
    health.rootId !== (await workspaceRootId(dir)) ||
    (member &&
      (health.target?.galaxyName !== member.galaxyName ||
        health.target?.universe !== world?.universe))
  )
    throw new Error(
      'Сервис на порту ' +
        port +
        ' не подтвердил настройки этой папки. Проверьте конфиг и перезапустите сервис.',
    );
}

export async function runLocal(dir: string, action: Action): Promise<void> {
  await execute(resolve(dir), action);
}

export async function runWorkspace(dir: string, action: Action): Promise<void> {
  const center = resolve(dir);
  const world = readWorkspace(center);
  if (!world) throw new Error('В ' + center + ' нет cognidoc.workspace.json. Запустите init.');
  const jobs: (Member | undefined)[] = [...world.galaxies];
  if (action === 'serve') jobs.push(undefined);
  if (action === 'stop') jobs.unshift(undefined);
  const failed: string[] = [];
  const started = Date.now();
  const elapsed = (start: number) => ((Date.now() - start) / 1000).toFixed(1) + ' c';
  const title = { generate: 'Генерация и публикация', serve: 'Запуск', stop: 'Остановка' }[action];
  for (const [i, member] of jobs.entries()) {
    const name = member?.galaxyName ?? 'Центр ' + world.universe;
    const start = Date.now();
    console.log(`\n[${i + 1}/${jobs.length}] ${title} · ${name}`);
    try {
      await execute(member ? resolve(center, member.dir) : center, action, world, member);
      console.log(`✓ ${name} · ${elapsed(start)}`);
    } catch (error) {
      failed.push(name);
      console.error(
        `✗ ${name} · ${elapsed(start)} · ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  console.log(
    `${title} · успешно ${jobs.length - failed.length} из ${jobs.length} · ${elapsed(started)}`,
  );
  if (failed.length) throw new Error('Не завершено · ' + failed.join(', '));
}
