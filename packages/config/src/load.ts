import { mkdtempSync, rmSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { tmpdir } from 'node:os';
import { extname, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build, type Plugin } from 'esbuild';
import { NATIVE_EXTENSIONS } from './find';

/**
 * Приведение конфига к модулю Node.
 *
 * `.js`, `.mjs`, `.cjs` импортируются напрямую — ровно так, как это сделал бы
 * сам Node, и с теми же сообщениями об ошибках.
 *
 * `.ts`, `.mts`, `.cts` собираются esbuild'ом во временный файл. Пользователь
 * не обязан держать собранный `dist` рядом с исходником: конфиг — это часть
 * проекта, которую пишут руками, и требовать шага сборки перед каждым
 * запуском значит ломать главный сценарий. Сборка кладётся в системный
 * временный каталог, а не рядом с конфигом: чужой каталог проекта не должен
 * получать мусор, который потом попадёт в разбор.
 *
 * Зависимости не бандлятся (`projectPackages`): конфиг волен
 * импортировать пакет из `node_modules`, и собирать его внутрь временного
 * файла значило бы дублировать чужой код и ломать нативные модули.
 */

/** Node ищет внешние пакеты от временного модуля. Разрешаем их от исходника,
 * сохраняя условия exports для import и require и нативную загрузку пакетов. */
const projectPackages: Plugin = {
  name: 'project-packages',
  setup(config) {
    config.onResolve({ filter: /^[^./]/ }, async (args) => {
      if (args.pluginData || isAbsolute(args.path) || isBuiltin(args.path)) return;
      const kind =
        args.kind === 'import-statement' && config.initialOptions.format === 'cjs'
          ? 'require-call'
          : args.kind;
      const result = await config.resolve(args.path, {
        resolveDir: args.resolveDir,
        importer: args.importer,
        kind,
        pluginData: true,
      });
      if (result.errors.length) return { errors: result.errors };
      const esm = kind === 'import-statement' || kind === 'dynamic-import';
      return {
        path: esm ? pathToFileURL(result.path).href : result.path,
        external: true,
      };
    });
  },
};

/**
 * Сообщение об ошибке из чего угодно, что ею прикидывается.
 *
 * `instanceof Error` здесь недостаточно: ошибки импорта приходят из другого
 * контекста исполнения, и проверка класса их не узнаёт — в текст уходил
 * `[object Object]` вместо причины. Поэтому читается поле `message`, а не
 * тип значения.
 */
function messageOf(error: unknown): string {
  if (typeof error === 'string') return error;

  const message = (error as { message?: unknown } | null)?.message;
  if (typeof message === 'string' && message.trim()) return message;

  return String(error);
}

/** Ошибка esbuild приходит с позицией в файле — её и надо показать. */
function describeBuildError(error: unknown, file: string): string {
  const problems = (error as { errors?: { text: string; location?: { line?: number } }[] }).errors;

  if (Array.isArray(problems) && problems.length > 0) {
    const lines = problems.map((problem) => {
      const at = problem.location?.line;
      return at ? `строка ${at}: ${problem.text}` : problem.text;
    });

    return `Не удалось собрать ${file}:\n  ${lines.join('\n  ')}`;
  }

  return `Не удалось собрать ${file}: ${messageOf(error)}`;
}

/**
 * Формат модуля по расширению исходника.
 *
 * `.cts` — это CommonJS: файл вправе писать `module.exports`, и собирать его
 * как ESM значит потерять экспорт. Остальные — ESM: `.mts` этого требует,
 * а `.ts` в проекте с `"type": "module"` почти наверняка ESM.
 */
function formatOf(file: string): { format: 'esm' | 'cjs'; ext: '.mjs' | '.cjs' } {
  return extname(file) === '.cts' ? { format: 'cjs', ext: '.cjs' } : { format: 'esm', ext: '.mjs' };
}

/**
 * Нативный импорт TypeScript.
 *
 * Node 24 умеет стирать типы сам, и это на два порядка дешевле сборки:
 * десятки миллисекунд против четырёх секунд запуска esbuild. Вся цена платится
 * на старте CLI, и платить её зря нельзя — конфиг читается перед каждым
 * запуском.
 *
 * Отказ не считается ошибкой конфига: `ERR_UNKNOWN_FILE_EXTENSION` и
 * `ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX` означают лишь «этот рантайм так не
 * умеет» — старый Node, `export =` в `.cts`, enum, декоратор. Тогда работает
 * сборка ниже.
 *
 * Синтаксическая ошибка — другое: `ERR_INVALID_TYPESCRIPT_SYNTAX` это
 * по-настоящему битый файл. Но и её лучше отдать esbuild: он сообщает строку
 * и колонку, а нативный импорт — только «unexpected token».
 */
const NATIVE_TS_REFUSALS = new Set([
  'ERR_UNKNOWN_FILE_EXTENSION',
  'ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX',
  'ERR_UNKNOWN_MODULE_FORMAT',
  'ERR_INVALID_TYPESCRIPT_SYNTAX',
]);

function refusesTypeScript(error: unknown): boolean {
  const code = (error as { code?: unknown }).code;

  return typeof code === 'string' && NATIVE_TS_REFUSALS.has(code);
}

/** `undefined` — нативный импорт не умеет этот файл, пробуем сборку. */
async function importTypeScriptNative(file: string): Promise<unknown | undefined> {
  try {
    return (await import(pathToFileURL(file).href)) as unknown;
  } catch (error) {
    if (refusesTypeScript(error)) return undefined;
    throw error;
  }
}

/** Сборка esbuild: путь для рантаймов, которые TypeScript не понимают сами. */
async function importTypeScriptBundled(file: string): Promise<unknown> {
  const dir = mkdtempSync(join(tmpdir(), 'cognidoc-config-'));
  const { format, ext } = formatOf(file);
  // Расширение выхода выбирается по формату, а не по исходнику: `.ts` на
  // выходе Node не импортирует вовсе.
  const target = join(dir, `config${ext}`);

  try {
    await build({
      entryPoints: [file],
      outfile: target,
      bundle: true,
      platform: 'node',
      format,
      target: 'node18',
      define: { 'import.meta.url': JSON.stringify(pathToFileURL(file).href) },
      plugins: [projectPackages],
      sourcemap: 'inline',
      logLevel: 'silent',
    });
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw new Error(describeBuildError(error, file));
  }

  try {
    return (await import(pathToFileURL(target).href)) as unknown;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Загружает модуль конфига и отдаёт его экспорт по умолчанию.
 *
 * Функция-фабрика поддерживается наравне с объектом: провайдеры — живые
 * объекты, и собрать их проще кодом, чем литералом.
 */
async function importConfig(file: string): Promise<unknown> {
  const value = NATIVE_EXTENSIONS.has(extname(file))
    ? ((await import(pathToFileURL(file).href)) as unknown)
    : await importTypeScript(file);

  const module = value as { default?: unknown };

  return module.default ?? module;
}

/**
 * Сначала нативная загрузка, затем сборка.
 *
 * Отдельная функция, а не ветка внутри `importConfig`: отказ нативного
 * импорта наступает уже после того, как модуль начал исполняться, и повторить
 * его сборкой можно только целиком.
 */
async function importTypeScript(file: string): Promise<unknown> {
  const native = await importTypeScriptNative(file);
  if (native !== undefined) {
    const module = native as { default?: unknown };

    return module.default ?? module;
  }

  const module = (await importTypeScriptBundled(file)) as { default?: unknown };
  return module.default ?? module;
}

export async function loadModule(file: string, projectRoot: string): Promise<unknown> {
  const resolved = resolve(file);

  let exported: unknown;

  try {
    exported = await importConfig(resolved);
  } catch (error) {
    // Ошибка сборки уже описывает себя сама: файл, строку и причину.
    // Приписывать к ней «не удалось загрузить» — только запутывать.
    const reason = messageOf(error);
    if (reason.startsWith('Не удалось собрать')) throw new Error(reason);

    throw new Error(`Не удалось загрузить конфигурацию ${resolved}: ${reason}`);
  }

  const value =
    typeof exported === 'function'
      ? await (exported as (context: { projectDir: string }) => Promise<unknown>)({
          projectDir: projectRoot,
        })
      : exported;

  // Пустой объект — тоже валидный конфиг: файл завели, настройки добавят позже.
  return value ?? {};
}
