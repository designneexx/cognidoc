import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { intro, outro } from '@clack/prompts';
import { readProjectEnv } from '@cognidoc/config';
import { applyFiles, installPackage, mergeEnv, planFiles, type FilePlan } from './files';
import { rememberServices } from './managed';
import { ask, Cancelled, choose, log, yes } from './prompts';
import { asDirectory } from './repositories';
import { addresses, existingCenter, selection, type Selection, type Target } from './selection';
import { dbAddress, provision, services, type Services } from './services';
import { runLocal, runWorkspace } from './workspace';

export type InitOptions = { dir: string; archive?: string; dryRun?: boolean };

function validArchive(value: string) {
  try {
    return value.toLowerCase().endsWith('.tgz') && statSync(value).isFile();
  } catch {
    return false;
  }
}

// При установке мастера через npm i ./cognidoc-*.tgz путь уже есть в lock-файле.
function suggestArchive(dir: string) {
  try {
    const lock = JSON.parse(readFileSync(join(dir, 'package-lock.json'), 'utf8'));
    const spec = lock.packages?.['node_modules/cognidoc']?.resolved;
    if (typeof spec === 'string' && spec.startsWith('file:')) {
      const path = resolve(dir, decodeURIComponent(spec.slice(5)));
      if (validArchive(path)) return path;
    }
  } catch {
    /* Нет подходящего npm lock-файла. */
  }
  return '';
}

export function projectPlans(
  selection: Selection,
  targets: Target[],
  options: Services,
): FilePlan[] {
  const universe = targets[0]?.workspace?.universe ?? '';
  return targets.map((t) => {
    const values = {
      ...options.values,
      COGNIDOC_GALAXY: !universe || t.workspace ? '' : t.galaxyName,
      COGNIDOC_UNIVERSE: universe,
      COGNIDOC_RAG_PORT: String(t.port),
      COGNIDOC_WEB_PORT: t.web ? String(t.web) : '',
    };
    return planFiles(
      t.dir,
      values,
      t.workspace,
      t.dir === selection.root &&
        (options.gatewayAction === 'create' ||
          existsSync(join(options.gatewayDir, '.cognidoc-gateway'))),
      t.dir === selection.root && !!selection.center,
    );
  });
}

function preview(plans: FilePlan[], options: Services, archive: string) {
  log.step('План изменений');
  const label = {
    create: 'создать и запустить',
    restore: 'подключить сохранённый том',
    start: 'запустить',
    use: 'использовать',
    later: 'настроить позже',
  };
  log.info(
    'Шлюз · ' +
      options.gateway.url +
      ' · ' +
      label[options.gatewayAction] +
      (options.gatewayAction === 'use' ? '' : ' · ' + options.gatewayDir) +
      '\nPostgreSQL · ' +
      dbAddress(options.database) +
      ' · ' +
      (options.databaseAction === 'create'
        ? 'создать чистую БД в новом томе'
        : label[options.databaseAction]) +
      '\nМодель · ' +
      options.gateway.model +
      ' · ' +
      (options.gateway.embedding ? 'семантический поиск' : 'лексический поиск'),
  );
  for (const plan of plans) {
    const files = plan.changes.map(
      (c) =>
        (c.before === undefined ? '+ ' : '~ ') +
        basename(c.path) +
        (c.conflict ? ' · конфликт' : ''),
    );
    if (plan.install)
      files.push('+ cognidoc · ' + plan.manager + ' · могут измениться манифест и lock-файл');
    log.message([plan.dir, ...(files.length ? files : ['без изменений'])].join('\n  '));
  }
  if (archive) log.info('Архив для установки · ' + archive);
  if (
    [options.gatewayAction, options.databaseAction].some(
      (a) => a === 'create' || a === 'start' || a === 'restore',
    )
  )
    log.info(
      'Для запуска созданных сервисов при generate и serve сохраню разрешение на этой машине в ~/.cognidoc/services. Пароли и ключи туда не записываются.',
    );
  log.info(
    'Изменяемые файлы будут скопированы в .cognidoc/init-*. Рабочий .env останется без изменений. Проверьте содержимое documentation.json перед коммитом.',
  );
}

async function conflicts(plans: FilePlan[]): Promise<boolean> {
  let custom = false;
  for (const plan of plans)
    for (const c of [...plan.changes]) {
      if (!c.conflict) continue;
      log.warn(c.path + ' · ' + c.conflict);
      if (basename(c.path) === 'package.json') {
        if (!(await yes('Заменить перечисленные конфликтующие скрипты с резервной копией?'))) {
          const previous = JSON.parse(c.before!.replace(/^\uFEFF/, ''));
          const next = JSON.parse(c.after);
          Object.assign(next.scripts, previous.scripts);
          c.after = JSON.stringify(next, null, 2) + '\n';
          if (JSON.stringify(previous) === JSON.stringify(next))
            plan.changes.splice(plan.changes.indexOf(c), 1);
          custom = true;
        }
      } else if (
        basename(c.path) !== 'cognidoc.config.mts' ||
        !(await yes('Заменить конфигурацию с резервной копией?'))
      ) {
        plan.changes.splice(plan.changes.indexOf(c), 1);
        custom = true;
      }
    }
  return custom;
}

async function finish(plans: FilePlan[], options: Services, ready: boolean) {
  if (!ready) {
    log.warn(
      'Сначала проверьте незавершённые настройки и собственные скрипты. Диагностика · npx --no-install cognidoc-gen doctor',
    );
    return;
  }
  const center = plans[0]?.workspace;
  const roots = center ? [plans[0]!] : plans;
  for (const root of roots) {
    const prefix = root.manager + ' run cognidoc:';
    log.info(
      [
        root.dir,
        prefix + 'generate-jsdoc',
        prefix + 'serve',
        center ? prefix + 'stop' : 'npx --no-install cognidoc-serve --stop',
        'Веб после запуска · http://127.0.0.1:' + root.values.COGNIDOC_WEB_PORT,
      ].join('\n'),
    );
  }
  if (center)
    log.info(
      'Запускайте команды из центра. Для обновления одной галактики можно запустить генерацию из её каталога.',
    );
  if (options.gatewayAction !== 'use')
    log.info(
      'Ручной запуск шлюза · npm run serve из ' +
        options.gatewayDir +
        '. Для остановки фонового шлюза · npm run stop, в терминале · Ctrl+C.',
    );
  if (options.databaseAction === 'create' || options.databaseAction === 'restore')
    log.info('Ручной запуск БД · docker start cognidoc-postgres-' + new URL(options.database).port);
  const action = await choose('Что сделать дальше?', [
    ['all', 'Сгенерировать документацию и запустить Cognidoc'],
    ['generate', 'Только сгенерировать документацию'],
    ['check', 'Проверить настройку без вызовов модели'],
    ['done', 'Завершить'],
  ]);
  if (action === 'done') return;
  if (action === 'check') {
    log.info(
      'До первой публикации и запуска серверов проверки документа и портов могут не пройти. После запуска повторите cognidoc-gen doctor.',
    );
    const { doctor } = await import('./doctor');
    for (const plan of roots) await doctor(plan.dir, false);
    return;
  }
  const n = center?.galaxies.length ?? plans.length;
  const limit = Number(options.values.COGNIDOC_MAX_TOKENS);
  log.warn(
    'Режим fast · ' +
      n +
      ' репозиториев · до ' +
      limit +
      ' токенов на запрос. Для четырёх вызовов обзора на репозиторий ориентир до ' +
      4 * n * limit +
      ' токенов. Классификация, повторы и эмбеддинги могут увеличить расход, кэш — уменьшить.',
  );
  if (!(await yes('Отправить материалы проектов настроенной модели и запустить генерацию?')))
    return;
  for (const root of roots) {
    const run = center ? runWorkspace : runLocal;
    await run(root.dir, 'generate');
    if (action === 'all') await run(root.dir, 'serve');
  }
}

/** До docker create сохраняем сгенерированный пароль отдельно от активного
 * окружения. Даже при прерывании настройки доступ к новой БД не потеряется. */
export async function applySetup(
  plans: FilePlan[],
  options: Services,
): Promise<boolean | undefined> {
  let recovery: string | undefined;
  if (options.databaseAction === 'create') {
    const dir = join(homedir(), '.cognidoc');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    recovery = join(dir, 'init-' + randomUUID() + '.env');
    writeFileSync(recovery, mergeEnv('', { COGNIDOC_DATABASE_URL: options.database }), {
      flag: 'wx',
      mode: 0o600,
    });
    log.info(
      'На случай прерывания реквизиты новой БД временно сохранены в ' +
        recovery +
        '. После записи конфигурации удалю эту копию.',
    );
  }
  const ready = await provision(options);
  if (
    !ready &&
    !(await yes('Сервисы не готовы. Всё равно записать непроверенные настройки в проекты?', false))
  ) {
    log.warn(
      'Конфигурации проектов не изменены. Уже созданные сервисы и файлы шлюза сохранены. После исправления повторите init.',
    );
    if (recovery) log.info('Файл с реквизитами новой БД · ' + recovery);
    return;
  }
  applyFiles(plans);
  if (recovery) unlinkSync(recovery);
  return ready && options.databaseAction !== 'later';
}

async function wizard(input: InitOptions) {
  const start = asDirectory(input.dir);
  const known = existingCenter(start);
  const owner = known ?? start;
  let direct: 'members' | 'settings' | undefined;
  if (known || existsSync(join(start, '.env.cognidoc'))) {
    const menu = await choose('Найдены настройки · ' + owner, [
      ...(known ? [['members', 'Добавить или исключить галактики'] as const] : []),
      ['settings', 'Настроить модель, поиск, БД или порты'],
      ['edit', 'Пройти все шаги заново'],
      ['doctor', 'Проверить работоспособность'],
      ['exit', 'Завершить'],
    ]);
    if (menu === 'exit') return;
    if (menu === 'members' || menu === 'settings') direct = menu;
    if (menu === 'doctor') {
      const { doctor } = await import('./doctor');
      await doctor(owner, false);
      return;
    }
  }
  const selected = await selection(start, direct);
  const primary =
    selected.center && selected.previous ? selected.center : selected.repositories[0]!.dir;
  const env = readProjectEnv(primary, {});
  if (
    !selected.center &&
    selected.repositories.some((r) => readProjectEnv(r.dir, {}).COGNIDOC_UNIVERSE)
  ) {
    if (
      !(await yes(
        'Среди папок есть участники вселенной. Переключить их в одиночный режим? Состав прежнего центра нужно будет обновить отдельно.',
      ))
    )
      return;
  }
  const gatewayDir = join(selected.root, 'cognidoc-gateway');
  if (selected.repositories.some((r) => r.dir === gatewayDir))
    throw Error('Для шлюза нужен каталог отдельно от анализируемых проектов.');
  log.info(
    'Источник общих настроек · ' +
      primary +
      '. Настройки Cognidoc, включая доступ к базе, будут общими для выбранных каталогов. Ключ модели остаётся только у шлюза.',
  );
  const options = await services(env, gatewayDir, !!input.dryRun, direct === 'members');
  const ports = [Number(new URL(options.gateway.url).port || 80)];
  if (options.database) {
    try {
      ports.push(Number(new URL(options.database).port || 5432));
    } catch {
      throw Error('Исправьте COGNIDOC_DATABASE_URL в исходной конфигурации.');
    }
  }
  const targets = await addresses(selected, ports);
  const plans = projectPlans(selected, targets, options);
  let archive = input.archive ? resolve(input.archive) : '';
  if (archive && !validArchive(archive))
    throw Error('Укажите существующий архив .tgz через --archive.');
  if (plans.some((p) => p.install) && !archive && !input.dryRun) {
    const suggested = [start, process.cwd(), ...plans.map((p) => p.dir)]
      .map(suggestArchive)
      .find(Boolean);
    archive = resolve(
      await ask(
        'Путь к архиву Cognidoc (.tgz) для всех новых установок',
        suggested,
        validArchive,
        'Укажите существующий файл .tgz',
      ),
    );
  }
  const custom = !input.dryRun && (await conflicts(plans));
  preview(plans, options, archive);
  if (input.dryRun) {
    log.success('Предпросмотр завершён. Изменений нет.');
    return;
  }
  for (;;) {
    const action = await choose('Применить изменения?', [
      ['apply', 'Применить'],
      ['details', 'Подробности'],
      ['back', 'Начать выбор заново'],
      ['cancel', 'Отмена'],
    ]);
    if (action === 'cancel') return;
    if (action === 'back') return 'again';
    if (action === 'apply') break;
    for (const plan of plans)
      log.info(
        plan.dir +
          '\n' +
          Object.keys(plan.values).join(', ') +
          '\n' +
          plan.changes
            .filter((c) => c.path.endsWith('package.json'))
            .flatMap((c) =>
              Object.entries(JSON.parse(c.after).scripts)
                .filter(([k]) => k.startsWith('cognidoc:'))
                .map(([k]) => k),
            )
            .join(', '),
      );
  }
  const ready = await applySetup(plans, options);
  if (ready === undefined) return;
  for (const plan of plans) {
    if (!plan.install) continue;
    log.step('Устанавливаю Cognidoc · ' + plan.dir);
    installPackage(plan, archive);
  }
  if (ready)
    rememberServices(
      plans.map((p) => p.dir),
      options.gateway.url,
      options.database,
      options.gatewayAction === 'use' ? undefined : options.gatewayDir,
      ['create', 'start', 'restore'].includes(options.databaseAction),
    );
  log.success('Конфигурации сохранены. Репозиториев · ' + selected.repositories.length);
  if (
    plans.some((p) =>
      p.changes.some(
        (c) =>
          c.before !== undefined &&
          /(\.env\.cognidoc|cognidoc\.config\.|workspace\.json)/.test(c.path),
      ),
    )
  )
    log.warn(
      'Если сервисы уже работают, остановите их перед повторным запуском, чтобы они перечитали настройки.',
    );
  await finish(plans, options, ready && !custom);
}

export async function init(input: InitOptions): Promise<void> {
  if (!process.stdin.isTTY || !process.stdout.isTTY)
    throw Error(
      'Для init нужен интерактивный терминал. Для диагностики выполните cognidoc-gen doctor.',
    );
  intro('Cognidoc · настройка окружения · Node.js ' + process.versions.node);
  try {
    while ((await wizard(input)) === 'again') {
      log.step('Возвращаюсь к выбору репозиториев');
    }
    outro('Мастер завершён.');
  } catch (error) {
    if (!(error instanceof Cancelled)) throw error;
    outro('Настройка прервана. Уже применённые изменения сохранены.');
    process.exitCode = 130;
  }
}
