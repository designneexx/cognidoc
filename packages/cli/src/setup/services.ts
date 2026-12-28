import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  dockerAvailable,
  gatewayOrigin,
  isPortFree,
  probeDatabase,
  probeGateway,
  setupDatabase,
  setupGateway,
  startDatabase,
  startGateway,
  type GatewayOptions,
  type GatewayStatus,
} from './infra';
import { databaseResources, restoreDatabase } from './infraDatabase';
import { runningGatewayPort, savedGateway } from './infraGateway';
import { ask, choose, log, number, secret, yes } from './prompts';
import { freePort } from './selection';

type ServiceAction = 'use' | 'create' | 'start' | 'later';
export type Services = {
  gateway: GatewayOptions;
  gatewayDir: string;
  gatewayAction: ServiceAction;
  database: string;
  databaseAction: ServiceAction | 'restore';
  live: boolean;
  verified: boolean;
  values: Record<string, string>;
};
export function gatewayTemplate(): string {
  const path = fileURLToPath(new URL('../templates/gateway', import.meta.url));
  return existsSync(path)
    ? path
    : fileURLToPath(new URL('../../../integrations/chat-gateway', import.meta.url));
}

export function gatewayFrom(env: NodeJS.ProcessEnv): GatewayOptions {
  return {
    url: env.COGNIDOC_GATEWAY_URL || 'http://127.0.0.1:3031',
    model: env.COGNIDOC_MODEL || '',
    maxOutputTokens: Number(env.COGNIDOC_MAX_OUTPUT_TOKENS) || undefined,
    ...(/^(1|true)$/i.test(env.COGNIDOC_EMBEDDINGS ?? '') && {
      embedding: {
        model: env.COGNIDOC_EMBED_MODEL || '',
        dimensions: Number(env.COGNIDOC_EMBED_DIMENSIONS),
      },
    }),
  };
}
function endpoint(input: string) {
  try {
    const url = new URL(input);
    return (
      ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.hash
    );
  } catch {
    return false;
  }
}
function local(input: string) {
  try {
    return !!gatewayOrigin(input);
  } catch {
    return false;
  }
}
function validDatabase(input: string) {
  try {
    const u = new URL(input);
    return (
      ['postgres:', 'postgresql:'].includes(u.protocol) &&
      !!u.hostname &&
      u.pathname.length > 1 &&
      !u.hash
    );
  } catch {
    return false;
  }
}
export function dbAddress(input: string): string {
  return validDatabase(input) ? new URL(input).host : 'адрес не задан';
}
export function gatewayReport(status: GatewayStatus): string {
  const report = [
    status.message,
    ...(['complete', 'stream', 'embedding'] as const).flatMap((k) =>
      status[k] === undefined ? [] : [k + (status[k] ? ' ✓' : ' ✗')],
    ),
  ].join(' · ');
  if (/\/(complete|stream) HTTP 404\b/.test(report))
    return (
      report +
      ' Шлюз отвечает. Проверьте GATEWAY_UPSTREAM_URL и имя модели. Для Chat Completions нужен полный путь, обычно /v1/chat/completions. Запуск второго шлюза на другом порту эту ошибку не исправит.'
    );
  if (/\/v1\/embeddings HTTP 404\b/.test(report))
    return report + ' Проверьте GATEWAY_EMBEDDING_URL в .env шлюза или выберите лексический поиск.';
  if (/HTTP (401|403)\b/.test(report))
    return report + ' Проверьте GATEWAY_API_KEY в .env шлюза и доступ к выбранной модели.';
  return report;
}

async function handlerUrl(prompt: string, suffix: 'chat/completions' | 'embeddings') {
  const value = await ask(prompt, '', endpoint, 'Нужен HTTP(S) URL без логина и пароля');
  const url = new URL(value);
  if (
    /\/v1\/?$/.test(url.pathname) &&
    (await yes(
      'Введён базовый адрес /v1. Добавить /' + suffix + ' для прямого HTTP-запроса?',
      true,
    ))
  ) {
    url.pathname = url.pathname.replace(/\/$/, '') + '/' + suffix;
    return url.href;
  }
  return value;
}

async function newGateway(options: GatewayOptions, dir: string) {
  const reuse = existsSync(join(dir, '.cognidoc-gateway'));
  const api = await choose('Подключение к модели', [
    ['api', 'OpenAI-совместимый API'],
    ['manual', 'Собственный HTTP API', 'настроить upstream.mjs и .env вручную'],
  ]);
  if (api === 'manual') {
    options.upstream = undefined;
    return;
  }
  options.upstream = await handlerUrl(
    'Полный адрес чата без ключей, обычно https://хост/v1/chat/completions',
    'chat/completions',
  );
  if (options.embedding)
    options.embeddingUrl = await handlerUrl(
      'Полный адрес эмбеддингов · обычно /v1/embeddings · используется тот же ключ',
      'embeddings',
    );
  else options.embeddingUrl = '';
  if (reuse) {
    const saved = savedGateway(dir, options);
    if (saved.canKeepKey && (await yes('Сохранить прежний ключ шлюза для тех же адресов?', true)))
      return;
    if (!saved.hasKey)
      log.info('В .env шлюза нет ключа. Ключ из .env проекта автоматически не копируется.');
    else if (!saved.canKeepKey) log.info('Адрес обработчика изменился. Введите ключ заново.');
  }
  options.key = await secret('API-ключ · оставьте пустым, если он не требуется');
}

function volumeHint(port: number) {
  return (
    'Сохранился том cognidoc-postgres-' +
    port +
    '-data. Удаление контейнера сохраняет данные и прежний пароль. Для чистой базы выберите другой порт.'
  );
}

async function newDatabasePort(docker: boolean, reserved: number, previous?: number) {
  const skip = new Set([reserved]);
  if (previous) skip.add(previous);
  for (;;) {
    const suggested = await freePort(5849, skip);
    if (docker) {
      const state = await databaseResources(suggested);
      if (state.container || state.volume) {
        log.info(
          state.volume
            ? volumeHint(suggested)
            : 'На порту ' + suggested + ' сохранён контейнер PostgreSQL.',
        );
        skip.add(suggested);
        continue;
      }
    }
    const port = await number('Порт новой локальной базы', suggested, 1, 65535);
    if (port === reserved || !(await isPortFree(port))) {
      log.warn('Порт ' + port + ' занят. Выберите другой порт.');
      continue;
    }
    if (docker && port !== suggested) {
      const state = await databaseResources(port);
      if (state.container || state.volume) {
        log.warn(
          state.volume ? volumeHint(port) : 'На порту ' + port + ' уже есть контейнер PostgreSQL.',
        );
        continue;
      }
    }
    return port;
  }
}

async function configureDB(env: NodeJS.ProcessEnv, semantic: boolean, reserved: number) {
  let database = env.COGNIDOC_DATABASE_URL ?? '';
  const docker = await dockerAvailable();
  log.step('PostgreSQL · ' + (docker ? 'локальный Docker готов' : 'локальный Docker недоступен'));
  let existing = false;
  let reachable = false;
  const saved = validDatabase(database) ? new URL(database) : undefined;
  const localDB = saved && ['localhost', '127.0.0.1'].includes(saved.hostname) && !saved.search;
  const savedPort = localDB ? Number(saved.port || 5432) : 5849;
  if (validDatabase(database)) {
    const host = new URL(database).hostname;
    if (
      ['localhost', '127.0.0.1', '[::1]'].includes(host) ||
      (await yes('Проверить подключение к ' + dbAddress(database) + ' из настроек?'))
    ) {
      const status = await probeDatabase(database, semantic);
      existing = status.ok;
      reachable = status.reachable;
      log.info(dbAddress(database) + ' · ' + status.message);
    }
  } else if (!(await isPortFree(5849)))
    log.info('Порт 5849 занят. Для проверки БД нужны реквизиты подключения.');
  const state = docker && !existing ? await databaseResources(savedPort) : undefined;
  if (state?.volume) log.info(volumeHint(savedPort));
  const restart = !reachable && state?.container && localDB;
  const restore =
    !reachable &&
    state?.volume &&
    !state.container &&
    savedPort !== reserved &&
    (await isPortFree(savedPort));
  const action = await choose(
    'Поднять PostgreSQL для документации?',
    [
      ['create', 'Создать чистую БД в Docker', 'Новый том, прежние данные останутся на месте'],
      ...(restart ? [['start', 'Запустить прежний контейнер', 'Порт ' + savedPort] as const] : []),
      ...(restore
        ? [
            [
              'restore',
              'Подключить прежний том к новому контейнеру',
              'Порт ' + savedPort + ' · нужен прежний пароль',
            ] as const,
          ]
        : []),
      ['use', existing ? 'Нет, использовать проверенную БД' : 'Нет, указать адрес существующей БД'],
      ['later', 'Настроить позже'],
    ],
    existing ? 'use' : restart ? 'start' : 'create',
  );
  if (action === 'create') {
    if (!docker)
      log.warn(
        'Перед применением запустите Docker Engine. При ошибке можно будет продолжить настройку.',
      );
    const db = await ask('Имя базы', 'cognidoc', (v) => /^[A-Za-z_][A-Za-z_0-9]{0,62}$/.test(v));
    const port = await newDatabasePort(
      docker,
      reserved,
      state?.volume || state?.container ? savedPort : undefined,
    );
    const password = (await yes('Сгенерировать надёжный пароль?', true))
      ? randomBytes(24).toString('base64url')
      : await secret('Пароль PostgreSQL', true);
    database =
      'postgresql://postgres:' + encodeURIComponent(password) + '@127.0.0.1:' + port + '/' + db;
  } else if (action === 'restore' || action === 'start') {
    if (
      !localDB ||
      !saved.password ||
      !(await yes('Использовать сохранённые реквизиты для порта ' + savedPort + '?', true))
    ) {
      const user = await ask('Пользователь прежней базы', 'postgres');
      const db = await ask('Имя прежней базы', 'cognidoc');
      const password = await secret('Действующий пароль PostgreSQL', true);
      database =
        'postgresql://' +
        encodeURIComponent(user) +
        ':' +
        encodeURIComponent(password) +
        '@127.0.0.1:' +
        savedPort +
        '/' +
        encodeURIComponent(db);
    }
  } else if (action === 'use') {
    while (!existing || !(await yes('Оставить подключение к ' + dbAddress(database) + '?', true))) {
      database = await secret(
        'COGNIDOC_DATABASE_URL · postgresql://пользователь:пароль@хост:порт/база',
        true,
      );
      if (!validDatabase(database)) {
        log.warn('Некорректный адрес PostgreSQL.');
        continue;
      }
      const status = await probeDatabase(database, semantic);
      log.info(status.message);
      if (status.ok) break;
      if (await yes('Сохранить этот адрес и подключить БД позже?'))
        return { database, databaseAction: 'later' as const };
      existing = false;
    }
  }
  return { database, databaseAction: action };
}

export async function services(
  env: NodeJS.ProcessEnv,
  gatewayDir: string,
  dry: boolean,
  reuse: boolean = false,
): Promise<Services> {
  const gateway = gatewayFrom(env);
  if (
    reuse &&
    env.COGNIDOC_MODEL &&
    env.COGNIDOC_GATEWAY_URL &&
    local(gateway.url) &&
    validDatabase(env.COGNIDOC_DATABASE_URL ?? '')
  ) {
    const database = env.COGNIDOC_DATABASE_URL!;
    const keys = [
      'COGNIDOC_GATEWAY_URL',
      'COGNIDOC_MODEL',
      'COGNIDOC_CONTEXT_TOKENS',
      'COGNIDOC_MAX_TOKENS',
      'COGNIDOC_MAX_OUTPUT_TOKENS',
      'COGNIDOC_CONCURRENCY',
      'COGNIDOC_EMBEDDINGS',
      'COGNIDOC_EMBED_MODEL',
      'COGNIDOC_EMBED_DIMENSIONS',
      'COGNIDOC_DATABASE_URL',
      'COGNIDOC_REQUIRE_PUBLICATION',
    ];
    if (keys.every((key) => env[key] !== undefined)) {
      const values = Object.fromEntries(keys.map((key) => [key, env[key]!]));
      const status = await probeGateway(gateway, false);
      log.info(gateway.url + ' · ' + status.message);
      return {
        gateway,
        gatewayDir,
        gatewayAction: 'use',
        database,
        databaseAction: 'use',
        live: false,
        verified: status.ok,
        values,
      };
    }
  }
  if (!local(gateway.url))
    gateway.url = await ask('Локальный шлюз (HTTP)', 'http://127.0.0.1:3031', local);
  const managed = existsSync(join(gatewayDir, '.cognidoc-gateway'));
  const active = managed ? await runningGatewayPort(gatewayDir) : undefined;
  const onDisk = managed ? savedGateway(gatewayDir, gateway).port : undefined;
  if (active) {
    log.info('Фоновый шлюз из ' + gatewayDir + ' уже работает на порту ' + active + '.');
    if (onDisk !== active)
      log.warn(
        'GATEWAY_PORT в .env шлюза отличается от запущенного порта. Для применения настроек нужна остановка через npm run stop в папке шлюза.',
      );
  }
  let status = await probeGateway(gateway, false);
  log.step(gateway.url + ' · ' + status.message);
  if (status.model) log.info('Модель шлюза · ' + status.model);
  const live =
    !dry &&
    (await yes(
      'Проверить /complete и /stream короткими запросами без исходников? Возможен расход токенов. При включённых эмбеддингах проверим и их.',
    ));
  const suggestedModel = gateway.model || status.model || 'qwen2-5-coder-32b-instruct-awq';
  gateway.model =
    live && status.reachable ? await ask('Модель для проверки', suggestedModel) : suggestedModel;
  let tested = false;
  if (live && status.reachable) {
    status = await probeGateway(gateway, true);
    tested = true;
    log.info(gatewayReport(status));
  }
  const anotherPort = active && active !== Number(gatewayOrigin(gateway.url).port || 80);
  const action = await choose(
    'Как подключить локальный шлюз?',
    [
      ['create', managed ? 'Перенастроить шлюз' : 'Создать и запустить шлюз', gatewayDir],
      ...(!active && !status.reachable && managed && onDisk
        ? [['start', 'Запустить существующий шлюз', gatewayDir + ' · порт ' + onDisk] as const]
        : []),
      ...(anotherPort
        ? [['running', 'Подключиться к работающему шлюзу этой папки', 'Порт ' + active] as const]
        : []),
      ['use', 'Использовать текущий адрес', gateway.url],
      ['other', 'Указать другой локальный адрес'],
    ],
    status.ok || (active && !anotherPort)
      ? 'use'
      : anotherPort
        ? 'running'
        : !status.reachable && managed && onDisk
          ? 'start'
          : 'create',
  );
  const gatewayAction = action === 'other' || action === 'running' ? 'use' : action;
  if (action === 'start') {
    gateway.url = 'http://127.0.0.1:' + onDisk;
  } else if (action === 'other' || action === 'running') {
    gateway.url =
      action === 'running'
        ? 'http://127.0.0.1:' + active
        : await ask('Адрес локального шлюза', gateway.url, local);
    status = await probeGateway(gateway, false);
    log.info(status.message);
  } else if (action === 'create') {
    while (managed && (await runningGatewayPort(gatewayDir))) {
      log.warn(
        'Один каталог поддерживает один фоновый шлюз. Остановите его в другом терминале командой npm run stop из ' +
          gatewayDir +
          '. Остановка прервёт текущие запросы.',
      );
      if (!(await yes('Проверить, что шлюз остановлен, и продолжить?')))
        throw Error('Настройки не изменены. После остановки шлюза повторите init.');
    }
    const port = await number(
      'Порт нового шлюза',
      await freePort(Number(gatewayOrigin(gateway.url).port || 80), new Set()),
      1,
      65535,
    );
    if (!(await isPortFree(port))) throw Error('Порт шлюза уже занят.');
    gateway.url = 'http://127.0.0.1:' + port;
  }
  if (!tested || action !== 'use')
    gateway.model = await ask(
      'Имя модели',
      action === 'other' || action === 'running' ? status.model || gateway.model : gateway.model,
    );
  const embedding = gateway.embedding;
  gateway.embedding = (await yes(
    'Использовать эмбеддинги для семантического поиска?',
    !!(embedding || (!env.COGNIDOC_EMBEDDINGS && status.embeddingModel)),
  ))
    ? {
        model: await ask('Имя модели эмбеддингов', embedding?.model || status.embeddingModel || ''),
        dimensions: await number(
          'Размерность вектора',
          embedding?.dimensions || status.dimensions || 1536,
          1,
          65535,
        ),
      }
    : undefined;
  const context = await number(
    'Контекстное окно модели в токенах',
    Number(env.COGNIDOC_CONTEXT_TOKENS) || 72000,
    1024,
  );
  let request = Math.min(context, Number(env.COGNIDOC_MAX_TOKENS) || 64000);
  let output = Math.min(
    gateway.maxOutputTokens || Math.min(16000, Math.floor(request / 4)),
    status.maxOutputTokens || request - 1,
    request - 1,
  );
  let concurrency = Number(env.COGNIDOC_CONCURRENCY) || 2;
  if (
    !(await yes(
      'Принять бюджет? Запрос до ' +
        request +
        ', ответ до ' +
        output +
        ', параллельность ' +
        concurrency,
      true,
    ))
  ) {
    request = await number('Общий лимит запроса и ответа', request, 512, context);
    output = await number('Лимит ответа', Math.min(output, request - 1), 1, request - 1);
    concurrency = await number('Параллельных вызовов', concurrency, 1, 128);
  }
  // Менять протокол чата и отправлять тесты по новому адресу можно только по выбору пользователя.
  gateway.maxOutputTokens = output;
  if (action === 'create') await newGateway(gateway, gatewayDir);
  else if (
    action !== 'start' &&
    live &&
    (!tested || action !== 'use' || JSON.stringify(embedding) !== JSON.stringify(gateway.embedding))
  ) {
    status = await probeGateway(gateway, true);
    log.info(gatewayReport(status));
  }
  if (!gateway.embedding) log.info('Лексический поиск. Запросов эмбеддингов не будет.');
  if (gatewayAction === 'use' && status.model && status.model !== gateway.model) {
    log.warn('Модель шлюза отличается от указанной. Проверьте COGNIDOC_MODEL и GATEWAY_MODEL.');
    status.ok = false;
  }
  const db = await configureDB(
    env,
    !!gateway.embedding,
    Number(gatewayOrigin(gateway.url).port || 80),
  );
  const values = {
    COGNIDOC_GATEWAY_URL: gateway.url,
    COGNIDOC_MODEL: gateway.model,
    COGNIDOC_CONTEXT_TOKENS: String(context),
    COGNIDOC_MAX_TOKENS: String(request),
    COGNIDOC_MAX_OUTPUT_TOKENS: String(output),
    COGNIDOC_CONCURRENCY: String(concurrency),
    COGNIDOC_EMBEDDINGS: String(!!gateway.embedding),
    COGNIDOC_EMBED_MODEL: gateway.embedding?.model ?? '',
    COGNIDOC_EMBED_DIMENSIONS: gateway.embedding ? String(gateway.embedding.dimensions) : '',
    COGNIDOC_DATABASE_URL: db.database,
    COGNIDOC_REQUIRE_PUBLICATION: '1',
  };
  return {
    ...db,
    gateway,
    gatewayDir,
    gatewayAction,
    live,
    values,
    verified: gatewayAction !== 'use' || status.ok,
  };
}

export async function provision(plan: Services): Promise<boolean> {
  let ready = plan.verified;
  for (const kind of ['database', 'gateway'] as const) {
    const action = kind === 'database' ? plan.databaseAction : plan.gatewayAction;
    if (action === 'use' || action === 'later') continue;
    let retry = false;
    for (;;) {
      try {
        if (kind === 'database') {
          log.step('Запускаю PostgreSQL и проверяю подключение · ' + dbAddress(plan.database));
          const semantic = !!plan.gateway.embedding;
          if (action === 'start') await startDatabase(plan.database, semantic);
          else if (action === 'restore') await restoreDatabase(plan.database, semantic);
          else await setupDatabase(plan.database, semantic, true);
          log.success('PostgreSQL готов.');
        } else {
          log.step('Запускаю шлюз · ' + plan.gatewayDir);
          if (retry && (await probeGateway(plan.gateway, false)).ok) {
            log.info('Шлюз уже отвечает. Проверяю его без повторного запуска.');
          } else if (action === 'start' || retry) await startGateway(plan.gatewayDir);
          else await setupGateway(plan.gatewayDir, gatewayTemplate(), plan.gateway);
          const status = await probeGateway(plan.gateway, plan.live);
          if (!status.ok) throw Error(gatewayReport(status));
          log.success(gatewayReport(status));
        }
        break;
      } catch (error) {
        log.warn(error instanceof Error ? error.message : 'Не удалось запустить сервис');
        if (kind === 'gateway')
          log.info(
            'Проверьте GATEWAY_UPSTREAM_URL и GATEWAY_API_KEY в ' +
              join(plan.gatewayDir, '.env') +
              ' и адаптер upstream.mjs. После изменения выполните npm run stop и npm run serve в папке шлюза.',
          );
        if (
          !(await yes(
            kind === 'database'
              ? 'Повторить с теми же реквизитами после исправления?'
              : 'Повторить проверку после исправления?',
            false,
          ))
        ) {
          ready = false;
          break;
        }
        retry = true;
      }
    }
  }
  return ready;
}
