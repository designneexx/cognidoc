import { relative, resolve, sep } from 'node:path';
import { loadProjectConfig, loadProjectEnv } from '@cognidoc/config';
import type { ProjectSettings } from '@cognidoc/contracts';
import { type ConfigOverrides } from '@cognidoc/core';
import { watch as watchFiles } from 'chokidar';
import { Command, Option } from 'commander';
import { type EditOptions } from './edit';

export const REPRESENTATION_DIR = 'philosophy-represenation';

type GenerateOptions = {
  dir?: string;
  config?: string;
  mode?: 'fast' | 'full';
  nodeGraph?: boolean;
  dry?: boolean;
  cache?: boolean;
  budget?: string;
  concurrency?: string;
  verbose?: boolean;
};

export type GenerateArgs = {
  targetDir: string;
  overrides: ConfigOverrides;
  help: boolean;
  /** Настройки из конфига проекта; пусто — конфига нет. */
  settings?: ProjectSettings;
};

type Handlers = {
  loadingConfig?: (start: string, config?: string) => void;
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
    .option(
      '--node-graph',
      'исследовать узлы моделью даже в fast (по конфигу в fast строится только структура графа)',
    )
    .option('--dry', 'прогнать конвейер на заглушках, без обращений к модели')
    .option(
      '--no-cache',
      'запустить анализ заново без кэша ответов, синтаксиса и готового документа',
    )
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
  loadingConfig?: Handlers['loadingConfig'],
): Promise<GenerateArgs> {
  if (options.dir === '') throw new Error('--dir требует путь к каталогу');

  const overrides: ConfigOverrides = {};
  if (options.mode !== undefined) overrides.mode = options.mode;
  if (options.nodeGraph) overrides.nodeGraph = true;
  if (options.dry) overrides.dryRun = true;
  if (options.cache === false) overrides.useCache = false;
  if (options.verbose) overrides.verbose = true;
  if (options.budget !== undefined)
    overrides.tokenBudget = Number.parseInt(options.budget, 10) || 0;
  if (options.concurrency !== undefined) {
    overrides.concurrency = Number.parseInt(options.concurrency, 10) || 4;
  }

  const start = options.dir || targetDir || process.cwd();
  loadingConfig?.(resolve(start), options.config && resolve(options.config));
  // Конфиг читает process.env уже при импорте. Не подмешиваем .env чужого cwd.
  loadProjectEnv(resolve(start));
  const { settings } = await loadProjectConfig({
    ...(options.config ? { explicit: options.config } : {}),
    start,
  });

  if (settings.world)
    throw new Error(
      'Генерация выполняется отдельно в каждом проекте вселенной. Выберите каталог участника.',
    );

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
  const nodeGraph = args.overrides.nodeGraph ?? args.settings?.core?.nodeGraph?.enabled ?? false;
  const watcher = watchFiles(rootDir, {
    ignoreInitial: true,
    ignored: (path) =>
      shouldIgnoreWatchPath(rootDir, path) ||
      (nodeGraph &&
        relative(rootDir, path)
          .split(sep)
          .some((part) => part === '.cognidoc' || part === '.token-optimizer')),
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
Задайте core.llm или core.customLlm и core.models в cognidoc.config.*.
Перед чтением конфига CLI загружает .env.cognidoc и .env из выбранного каталога.
`,
    );
  addGenerateOptions(program);

  program
    .command('init')
    .description('настроить репозитории, модель, PostgreSQL и Мировую вселенную')
    .option('--dir <каталог>', 'где искать репозитории')
    .option('--archive <файл>', 'локальный npm-архив Cognidoc (.tgz)')
    .option('--dry-run', 'составить план без установки, запуска сервисов и вызовов модели')
    .action(async (options) => {
      const { init } = await import('./setup/init');
      await init({ ...options, dir: resolve(options.dir ?? program.opts().dir ?? '.') });
    });

  program
    .command('doctor')
    .description('проверить окружение и публикацию, без исправлений')
    .option('--dir <каталог>', 'папка сервиса или центра')
    .option(
      '--live',
      'отправить короткие тестовые запросы настроенной модели, возможен расход токенов',
    )
    .action(async (options) => {
      const { doctor } = await import('./setup/doctor');
      if (!(await doctor(resolve(options.dir ?? program.opts().dir ?? '.'), !!options.live)))
        process.exitCode = 1;
    });

  program
    .command('workspace')
    .description('выполнить команду для всех галактик из папки центра')
    .argument('<операция>', 'generate, serve или stop')
    .option('--dir <каталог>', 'папка центра')
    .action(async (action, options) => {
      if (!['generate', 'serve', 'stop'].includes(action))
        throw Error('Выберите generate, serve или stop.');
      const { runWorkspace } = await import('./setup/workspace');
      await runWorkspace(resolve(options.dir ?? program.opts().dir ?? '.'), action);
    });

  program.action(async (targetDir: string | undefined, options: GenerateOptions) => {
    if (!targetDir && !options.dir && !options.nodeGraph) {
      program.outputHelp();
      return;
    }
    await handlers.generate(await generateArgs(targetDir, options, handlers.loadingConfig));
  });

  const generate = program
    .command('generate')
    .description(`разобрать проект и записать ${REPRESENTATION_DIR}/`)
    .argument('[каталог]', 'проект для разбора');
  addGenerateOptions(generate);
  function mergedOptions(command: Command, options: GenerateOptions): GenerateOptions {
    // Опции до команды принадлежат корневой команде, после неё — подкоманде.
    const rootOptions = program.opts<GenerateOptions>();
    const merged: GenerateOptions = {};
    for (const key of [
      'dir',
      'config',
      'mode',
      'nodeGraph',
      'dry',
      'cache',
      'budget',
      'concurrency',
      'verbose',
    ] as const) {
      const value = command.getOptionValueSource(key) === 'cli' ? options[key] : rootOptions[key];
      if (value !== undefined) Object.assign(merged, { [key]: value });
    }
    return merged;
  }
  generate.action(async (targetDir: string | undefined, options: GenerateOptions) => {
    await handlers.generate(
      await generateArgs(targetDir, mergedOptions(generate, options), handlers.loadingConfig),
    );
  });

  const watch = program
    .command('watch')
    .description('создать документацию и обновлять её при изменениях файлов')
    .argument('[каталог]', 'проект для разбора');
  addGenerateOptions(watch);
  watch.action(async (targetDir: string | undefined, options: GenerateOptions) => {
    const mode = options.mode ?? program.opts<GenerateOptions>().mode;
    const nodeGraph = options.nodeGraph ?? program.opts<GenerateOptions>().nodeGraph;
    await watchProject(
      await generateArgs(
        targetDir,
        nodeGraph ? mergedOptions(watch, options) : { ...options, mode },
        handlers.loadingConfig,
      ),
      handlers.generate,
    );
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
        const rootOptionNames = [
          'dir',
          'mode',
          'nodeGraph',
          'dry',
          'cache',
          'budget',
          'concurrency',
          'verbose',
        ];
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
