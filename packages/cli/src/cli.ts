import { relative, resolve, sep } from 'node:path';
import { loadProjectConfig } from '@cognidoc/config';
import type { ProjectSettings } from '@cognidoc/contracts';
import { type ConfigOverrides } from '@cognidoc/core';
import { watch as watchFiles } from 'chokidar';
import { Command, Option } from 'commander';
import { type EditOptions } from './edit';

export const REPRESENTATION_DIR = 'philosophy-represenation';

export const USAGE: string = `
cognidoc-gen — представление о проекте, составленное командой авторских моделей

  cognidoc-gen generate --dir <каталог> [опции]
  cognidoc-gen watch --dir <каталог> [опции]

Команды:
  generate           разобрать проект и записать ${REPRESENTATION_DIR}/
  watch              создать документацию и обновлять её при изменениях файлов

Опции:
  --dir <каталог>    проект для разбора (по умолчанию текущий каталог)
  --mode <режим>     fast — быстрая подготовка; full — полный анализ (по умолчанию)
  --dry              прогнать весь конвейер на заглушках, без обращений к модели
  --no-cache         игнорировать кэш ответов
  --budget <N>       потолок в токенах на прогон (0 — без ограничения)
  --concurrency <N>  сколько запросов к модели одновременно
  -v, --verbose      подробный след работы
  -h, --help         эта справка

Результат в корне разбираемого проекта:
  ${REPRESENTATION_DIR}/documentation.json  представление проекта для «Спроси Вики»
  .cognidoc/run/                            след этапов генерации

Окружение (.env):
  OPEN_AI_API_KEY    ключ
  OPEN_AI_BASE_URL   адрес совместимого с OpenAI API
  LLM_MODEL_FAST     модель для разбора по файлам (по умолчанию gpt-5.4-nano)
  LLM_MODEL_HEAVY    модель для синтеза, сверки и письма (по умолчанию = FAST)
`;

type GenerateOptions = {
  dir?: string;
  config?: string;
  mode?: 'fast' | 'full';
  dry?: boolean;
  cache?: boolean;
  budget?: string;
  concurrency?: string;
  verbose?: boolean;
};

type GenerateArgs = {
  targetDir: string;
  overrides: ConfigOverrides;
  help: boolean;
  /** Настройки из конфига проекта; пусто — конфига нет. */
  settings?: ProjectSettings;
};

type Handlers = {
  generate: (args: GenerateArgs) => Promise<void>;
  edit: (options: EditOptions) => Promise<void>;
};

function addGenerateOptions(command: Command): Command {
  return command
    .option('--dir <каталог>', 'проект для разбора (по умолчанию текущий каталог)')
    .option('-c, --config <файл>', 'файл конфигурации cognidoc.config.*')
    .addOption(
      new Option(
        '--mode <режим>',
        'fast — быстрая подготовка; full — полный анализ (по умолчанию)',
      ).choices(['fast', 'full']),
    )
    .option('--dry', 'прогнать конвейер на заглушках, без обращений к модели')
    .option('--no-cache', 'игнорировать кэш ответов')
    .option('--budget <N>', 'потолок в токенах на прогон (0 — без ограничения)')
    .option('--concurrency <N>', 'сколько запросов к модели одновременно')
    .option('-v, --verbose', 'подробный след работы');
}

/**
 * Собирает аргументы прогона, догружая конфигурацию проекта.
 *
 * Каталог выбирается в таком порядке: `--dir`, позиционный аргумент,
 * `projectDir` из конфига, cwd. Конфиг при этом ищется от того каталога,
 * который известен до его загрузки: явный `--dir` важнее, иначе запуск
 * `generate --dir ../other` читал бы конфиг текущего каталога.
 */
async function generateArgs(
  targetDir: string | undefined,
  options: GenerateOptions,
): Promise<GenerateArgs> {
  if (options.dir === '') throw new Error('--dir требует путь к каталогу');

  const overrides: ConfigOverrides = {};
  if (options.mode !== undefined) overrides.mode = options.mode;
  if (options.dry) overrides.dryRun = true;
  if (options.cache === false) overrides.useCache = false;
  if (options.verbose) overrides.verbose = true;
  if (options.budget !== undefined)
    overrides.tokenBudget = Number.parseInt(options.budget, 10) || 0;
  if (options.concurrency !== undefined) {
    overrides.concurrency = Number.parseInt(options.concurrency, 10) || 4;
  }

  const start = options.dir || targetDir || process.cwd();
  const { settings } = await loadProjectConfig({
    ...(options.config ? { explicit: options.config } : {}),
    start,
  });

  /**
   * Порядок важен: `projectDir` из конфига заполняет пустое место, но не
   * перебивает явно выбранный каталог. Конфиг описывает проект, а `--dir`
   * говорит, что человек сейчас смотрит в другое место.
   */
  const resolvedDir = options.dir || targetDir || settings.projectDir || process.cwd();

  return {
    targetDir: resolvedDir,
    overrides,
    help: false,
    ...(Object.keys(settings).length > 0 ? { settings } : {}),
  };
}

function shouldIgnoreWatchPath(rootDir: string, path: string): boolean {
  const relativePath = relative(rootDir, path);
  if (!relativePath) return false;

  return relativePath
    .split(sep)
    .some((part) => part === 'node_modules' || part === '.git' || part === REPRESENTATION_DIR);
}

async function watchProject(args: GenerateArgs, generate: Handlers['generate']): Promise<void> {
  const rootDir = resolve(args.targetDir);
  const watcher = watchFiles(rootDir, {
    ignoreInitial: true,
    ignored: (path) => shouldIgnoreWatchPath(rootDir, path),
  });

  let ready = false;
  const readyPromise = new Promise<void>((resolveReady, rejectReady) => {
    watcher.once('ready', () => {
      ready = true;
      resolveReady();
    });
    watcher.on('error', (error: unknown) => {
      if (!ready) {
        rejectReady(error);
      } else {
        process.stderr.write(
          `Ошибка наблюдения за файлами: ${error instanceof Error ? error.message : String(error)}\n`,
        );
        process.exitCode = 1;
      }
    });
  });

  try {
    await readyPromise;
  } catch (error: unknown) {
    await watcher.close();
    throw error;
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  let running = false;
  let pending = false;
  let stopped = false;
  let activeGeneration: Promise<void> | undefined;

  const runGeneration = async (): Promise<void> => {
    if (running) {
      pending = true;
      return;
    }

    running = true;
    try {
      do {
        pending = false;
        try {
          await generate(args);
        } catch (error: unknown) {
          process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
          process.exitCode = 1;
        }
      } while (pending && !stopped);
    } finally {
      running = false;
    }
  };

  activeGeneration = runGeneration();
  await activeGeneration;
  process.stdout.write(`Наблюдение за ${rootDir}. Для остановки нажмите Ctrl+C.\n`);

  watcher.on('all', (event, changedPath) => {
    if (stopped || !['add', 'change', 'unlink'].includes(event)) return;
    if (shouldIgnoreWatchPath(rootDir, changedPath)) return;

    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      if (stopped) return;
      activeGeneration = runGeneration();
      void activeGeneration;
    }, 300);
  });

  await new Promise<void>((resolveStop) => {
    const stop = (): void => {
      if (stopped) return;
      stopped = true;
      if (timer) clearTimeout(timer);
      void (async () => {
        await watcher.close();
        await activeGeneration;
        resolveStop();
      })().catch((error: unknown) => {
        process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
        process.exitCode = 1;
        resolveStop();
      });
    };

    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  });
}

/** CLI генерации: без явного --mode ядро сохраняет полный анализ. */
export function createProgram(handlers: Handlers): Command {
  const program = new Command();
  program
    .name('cognidoc-gen')
    .description('представление о проекте, составленное командой авторских моделей')
    .enablePositionalOptions()
    .argument('[каталог]', 'проект для разбора')
    .addHelpText(
      'after',
      `
Результат: ${REPRESENTATION_DIR}/documentation.json в корне разбираемого проекта.
Окружение (.env): OPEN_AI_API_KEY, OPEN_AI_BASE_URL, LLM_MODEL_FAST, LLM_MODEL_HEAVY.
`,
    );
  addGenerateOptions(program);

  program.action(async (targetDir: string | undefined, options: GenerateOptions) => {
    if (!targetDir && !options.dir) {
      program.outputHelp();
      return;
    }
    await handlers.generate(await generateArgs(targetDir, options));
  });

  const generate = program
    .command('generate')
    .description(`разобрать проект и записать ${REPRESENTATION_DIR}/`)
    .argument('[каталог]', 'проект для разбора');
  addGenerateOptions(generate);
  generate.action(async (targetDir: string | undefined, options: GenerateOptions) => {
    // Опции до команды принадлежат корневой команде, после неё — generate.
    const rootOptions = program.opts<GenerateOptions>();
    const merged: GenerateOptions = {};
    for (const key of [
      'dir',
      'config',
      'mode',
      'dry',
      'cache',
      'budget',
      'concurrency',
      'verbose',
    ] as const) {
      const value = generate.getOptionValueSource(key) === 'cli' ? options[key] : rootOptions[key];
      if (value !== undefined) Object.assign(merged, { [key]: value });
    }
    await handlers.generate(await generateArgs(targetDir, merged));
  });

  const watch = program
    .command('watch')
    .description('создать документацию и обновлять её при изменениях файлов')
    .argument('[каталог]', 'проект для разбора');
  addGenerateOptions(watch);
  watch.action(async (targetDir: string | undefined, options: GenerateOptions) => {
    const mode = options.mode ?? program.opts<GenerateOptions>().mode;
    await watchProject(await generateArgs(targetDir, { ...options, mode }), handlers.generate);
  });

  program
    .command('edit')
    .description('показать или применить инструкции по правке проекта')
    .argument('<источник>', 'путь к файлу инструкций или http(s)-ссылка')
    .option('--dir <каталог>', 'проект для правки (по умолчанию текущий каталог)')
    .option('-y, --yes', 'применить инструкции вместо показа плана')
    .option('--allow-install', 'разрешить установку пакетов')
    .action(
      async (source: string, options: { dir?: string; yes?: boolean; allowInstall?: boolean }) => {
        const rootOptionNames = ['dir', 'mode', 'dry', 'cache', 'budget', 'concurrency', 'verbose'];
        if (rootOptionNames.some((name) => program.getOptionValueSource(name) === 'cli')) {
          throw new Error('опции команды edit нужно указывать после edit');
        }
        if (!source)
          throw new Error('укажите источник инструкций: путь к файлу или http(s)-ссылку');
        if (options.dir === '') throw new Error('--dir требует путь к каталогу');
        await handlers.edit({
          source,
          projectDir: options.dir ?? process.cwd(),
          apply: options.yes ?? false,
          allowInstall: options.allowInstall ?? false,
        });
      },
    );

  return program;
}
