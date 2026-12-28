import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join, resolve } from 'node:path';
import { configIn } from '@cognidoc/config';
import spawn from 'cross-spawn';
import { parse } from 'dotenv';
import { managerFor } from './repositories';
import type { Workspace } from './workspace';

const serviceConfig = [
  "import { createLocalConfig, defineConfig } from 'cognidoc';",
  '',
  "export default defineConfig(createLocalConfig({ world: false, galaxyDir: '.' }));",
  '',
].join('\n');

const centerConfig = [
  "import { readFileSync } from 'node:fs';",
  "import { createLocalConfig, defineConfig } from 'cognidoc';",
  '',
  "const workspace = JSON.parse(readFileSync(new URL('./cognidoc.workspace.json', import.meta.url), 'utf8'));",
  'export default defineConfig(createLocalConfig({',
  '  world: true,',
  '  galaxies: workspace.galaxies.map(({ galaxyName, port }: { galaxyName: string; port: number }) => ({',
  "    galaxyName, url: 'http://127.0.0.1:' + port,",
  '  })),',
  '}));',
  '',
].join('\n');

export function managedConfig(text: string, world: boolean): boolean {
  return text.replaceAll('\r\n', '\n').trim() === (world ? centerConfig : serviceConfig).trim();
}

function current(path: string) {
  let stat;
  try {
    stat = lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  if (!stat.isFile() || stat.isSymbolicLink()) throw Error('Ожидался обычный файл — ' + path);
  return readFileSync(path, 'utf8');
}
function newline(text: string) {
  return text.includes('\r\n') ? '\r\n' : '\n';
}

export function ignoreRules(before: string, gateway = false, center = false): string {
  const nl = newline(before);
  const marker = '# Cognidoc · локальные файлы';
  const lines = [
    marker,
    '/.cognidoc/',
    '/.env.cognidoc',
    '/node_modules/',
    ...(gateway || before.includes('/cognidoc-gateway/') ? ['/cognidoc-gateway/'] : []),
    ...(center || before.includes('/cognidoc-world/') ? ['/cognidoc-world/'] : []),
    '!/philosophy-represenation/',
    '/philosophy-represenation/*',
    '!/philosophy-represenation/documentation.json',
  ];
  const block = lines.join(nl);
  if ((nl + before + nl).includes(nl + block + nl)) return before;
  return (before ? before + (before.endsWith('\n') ? '' : nl) + nl : '') + block + nl;
}

export function mergeEnv(before: string, values: Record<string, string>): string {
  const nl = newline(before);
  const pending = new Map(Object.entries(values));
  const existing = parse(before);
  const result = before.split(/\r?\n/).map((line) => {
    const key = /^\s*(?:export\s+)?([A-Z_0-9]+)\s*=/.exec(line)?.[1];
    if (!key || !Object.hasOwn(values, key)) return line;
    if (!pending.has(key)) throw Error('Повторяется переменная ' + key + ' в .env.cognidoc');
    pending.delete(key);
    if (existing[key] === values[key]) return line;
    return key + '=' + encode(values[key]!);
  });
  function encode(value: string) {
    if (/[\r\n\0]/.test(value))
      throw Error('Переносы строк в параметрах Cognidoc не поддерживаются.');
    for (const quote of ["'", '`', '"']) {
      if (!value.includes(quote)) return quote + value + quote;
    }
    throw Error('Не удалось сохранить параметр в .env.cognidoc. Проверьте кавычки.');
  }
  if (!before) result[0] = '# Cognidoc · локальные настройки';
  if (result.at(-1) === '') result.pop();
  for (const [key, value] of pending) result.push(key + '=' + encode(value));
  const output = result.join(nl) + nl;
  const check = parse(output);
  for (const [k, v] of Object.entries({ ...existing, ...values }))
    if (check[k] !== v) throw Error('Проверьте значение ' + k + ' в .env.cognidoc');
  return output;
}

const generate = 'cognidoc:generate-jsdoc';
const serve = 'cognidoc:serve';
function scripts(center: boolean) {
  return {
    [generate]: center
      ? 'cognidoc-gen workspace generate'
      : 'cognidoc-gen generate --dir . --mode fast',
    [serve]: center ? 'cognidoc-gen workspace serve' : 'cognidoc-serve',
    ...(center ? { 'cognidoc:stop': 'cognidoc-gen workspace stop' } : {}),
  };
}
export type Change = { path: string; before?: string; after: string; conflict?: string };
export type FilePlan = {
  dir: string;
  changes: Change[];
  manager: ReturnType<typeof managerFor>;
  install: boolean;
  workspace?: Workspace;
  values: Record<string, string>;
};

// Не исполняем загружаемый код для обнаружения пакета.
export function installed(dir: string): boolean {
  try {
    const entry = createRequire(join(dir, 'package.json')).resolve('cognidoc');
    const root = dirname(dirname(entry));
    const data = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    return (
      !!data.bin?.['cognidoc-serve'] &&
      readFileSync(join(root, 'index.mjs'), 'utf8').includes('createLocalConfig')
    );
  } catch {
    return false;
  }
}

export function planFiles(
  dir: string,
  values: Record<string, string>,
  workspace?: Workspace,
  gateway = false,
  center = false,
): FilePlan {
  const changes: Change[] = [];
  if (existsSync(dir) && lstatSync(dir).isSymbolicLink())
    throw Error('Выберите реальный каталог вместо ссылки — ' + dir);
  const change = (name: string, after: string, conflict?: string) => {
    const path = join(dir, name);
    const before = current(path);
    if (before !== after) changes.push({ path, before, after, conflict });
  };
  const tracked = spawn.sync('git', ['ls-files', '--', '.env.cognidoc'], {
    cwd: dir,
    encoding: 'utf8',
    windowsHide: true,
    env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))),
  });
  if (tracked.stdout?.trim())
    throw Error(
      'Git уже отслеживает ' +
        join(dir, '.env.cognidoc') +
        '. Сначала исключите этот файл из индекса Git.',
    );
  change('.gitignore', ignoreRules(current(join(dir, '.gitignore')) ?? '', gateway, center));
  const pkgFile = join(dir, 'package.json');
  const raw = current(pkgFile) ?? '';
  const pkg = raw
    ? JSON.parse(raw.replace(/^\uFEFF/, ''))
    : { name: workspace ? 'cognidoc-world' : 'cognidoc-local', private: true };
  if (
    !pkg ||
    typeof pkg !== 'object' ||
    Array.isArray(pkg) ||
    (pkg.scripts && (typeof pkg.scripts !== 'object' || Array.isArray(pkg.scripts)))
  )
    throw Error('Проверьте ' + pkgFile);
  const commands = scripts(!!workspace);
  const conflicts = Object.entries(commands)
    .filter(([k, v]) => Object.hasOwn(pkg.scripts ?? {}, k) && pkg.scripts[k] !== v)
    .map(([k]) => k);
  if (Object.entries(commands).some(([k, v]) => pkg.scripts?.[k] !== v)) {
    pkg.scripts = { ...pkg.scripts, ...commands };
    const nl = newline(raw);
    change(
      'package.json',
      JSON.stringify(pkg, null, raw.match(/\n([ \t]+)"/)?.[1] ?? 2).replaceAll('\n', nl) + nl,
      conflicts.length ? 'Существующие скрипты ' + conflicts.join(', ') : undefined,
    );
  }
  const config = configIn(dir);
  const template = workspace ? centerConfig : serviceConfig;
  if (config && basename(config) !== 'cognidoc.config.mts') {
    // Конфиги других форматов могут иметь более высокий приоритет.
    changes.push({
      path: config,
      before: current(config),
      after: template,
      conflict: 'Собственная конфигурация. Сохраните её и проверьте параметры вручную.',
    });
  } else if (!config || !managedConfig(current(config)!, !!workspace))
    change(
      'cognidoc.config.mts',
      template,
      config ? 'Существующий конфиг отличается от шаблона мастера' : undefined,
    );
  change('.env.cognidoc', mergeEnv(current(join(dir, '.env.cognidoc')) ?? '', values));
  if (workspace) change('cognidoc.workspace.json', JSON.stringify(workspace, null, 2) + '\n');
  const declared = pkg.dependencies?.cognidoc || pkg.devDependencies?.cognidoc;
  return {
    dir,
    changes,
    manager: managerFor(dir),
    install: !declared || !installed(dir),
    workspace,
    values,
  };
}

export function applyFiles(plans: FilePlan[]): void {
  const changes = plans.flatMap((plan) => plan.changes);
  const id = randomUUID();
  for (const { path, before } of changes) {
    if (current(path) !== before)
      throw Error('Файл изменился после предпросмотра, повторите init — ' + path);
    const service = join(dirname(path), '.cognidoc');
    if (existsSync(service) && lstatSync(service).isSymbolicLink())
      throw Error('Служебный каталог не должен быть ссылкой — ' + service);
  }
  for (const { path, before, after } of changes) {
    const dir = dirname(path);
    mkdirSync(dir, { recursive: true });
    if (before !== undefined) {
      const backup = join(dir, '.cognidoc', 'init-' + id);
      mkdirSync(backup, { recursive: true, mode: 0o700 });
      writeFileSync(join(backup, basename(path)), before, { flag: 'wx', mode: 0o600 });
    }
    const tmp = join(dir, '.cognidoc', 'write-' + id);
    mkdirSync(dirname(tmp), { recursive: true, mode: 0o700 });
    writeFileSync(tmp, after, { flag: 'wx', mode: 0o600 });
    if (current(path) !== before) throw Error('Файл изменился во время настройки — ' + path);
    renameSync(tmp, path);
  }
}

export function installPackage(plan: FilePlan, archive: string): void {
  const manager = plan.manager;
  const env = { ...process.env, YARN_ENABLE_SCRIPTS: 'false' };
  const spec = 'file:' + resolve(archive).replaceAll('\\', '/');
  const args =
    manager === 'npm'
      ? ['install', '-D', '--ignore-scripts', '--no-fund', '--no-audit', spec]
      : ['add', '-D', ...(manager === 'yarn' ? [] : ['--ignore-scripts']), spec];
  if (manager === 'yarn') {
    const version = spawn.sync('yarn', ['--version'], { cwd: plan.dir, encoding: 'utf8', env });
    if (version.stdout?.startsWith('1.')) args.splice(2, 0, '--ignore-scripts');
  }
  const r = spawn.sync(manager, args, { cwd: plan.dir, stdio: 'inherit', env });
  if (r.status !== 0 || !installed(plan.dir))
    throw Error(
      'Не удалось установить актуальный Cognidoc в ' +
        plan.dir +
        '. Проверьте архив и ' +
        manager +
        ', затем повторите init.',
    );
}
