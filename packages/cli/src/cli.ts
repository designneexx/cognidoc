import { type ConfigOverrides } from '@cognidoc/core';
import { Command } from 'commander';
import { type EditOptions } from './edit';

export const REPRESENTATION_DIR = 'philosophy-represenation';

export const USAGE: string = `
philosophy-doc-gen — представление о проекте, составленное командой авторских моделей

  philosophy-doc-gen generate --dir <каталог> [опции]

Команды:
  generate           разобрать проект и записать ${REPRESENTATION_DIR}/

Опции:
  --dir <каталог>    проект для разбора (по умолчанию текущий каталог)
  --dry              прогнать весь конвейер на заглушках, без обращений к модели
  --no-cache         игнорировать кэш ответов
  --budget <N>       потолок в токенах на прогон (0 — без ограничения)
  --concurrency <N>  сколько запросов к модели одновременно
  -v, --verbose      подробный след работы
  -h, --help         эта справка

Результат в корне разбираемого проекта:
  ${REPRESENTATION_DIR}/main.md    полное представление, выстроенное как порядок изучения
  ${REPRESENTATION_DIR}/index.md   справочник: каждый файл, его роль и чему он служит
  ${REPRESENTATION_DIR}/details/   страница на каждый файл, структура повторяет проект

Окружение (.env):
  OPEN_AI_API_KEY    ключ
  OPEN_AI_BASE_URL   адрес совместимого с OpenAI API
  LLM_MODEL_FAST     модель для разбора по файлам (по умолчанию gpt-5.4-nano)
  LLM_MODEL_HEAVY    модель для синтеза, сверки и письма (по умолчанию = FAST)
`;

type GenerateOptions = {
  dir?: string;
  dry?: boolean;
  cache?: boolean;
  budget?: string;
  concurrency?: string;
  verbose?: boolean;
};

type GenerateArgs = { targetDir: string; overrides: ConfigOverrides; help: boolean };

type Handlers = {
  generate: (args: GenerateArgs) => Promise<void>;
  edit: (options: EditOptions) => Promise<void>;
};

function addGenerateOptions(command: Command): Command {
  return command
    .option('--dir <каталог>', 'проект для разбора (по умолчанию текущий каталог)')
    .option('--dry', 'прогнать конвейер на заглушках, без обращений к модели')
    .option('--no-cache', 'игнорировать кэш ответов')
    .option('--budget <N>', 'потолок в токенах на прогон (0 — без ограничения)')
    .option('--concurrency <N>', 'сколько запросов к модели одновременно')
    .option('-v, --verbose', 'подробный след работы');
}

function generateArgs(targetDir: string | undefined, options: GenerateOptions): GenerateArgs {
  if (options.dir === '') throw new Error('--dir требует путь к каталогу');

  const overrides: ConfigOverrides = {};
  if (options.dry) overrides.dryRun = true;
  if (options.cache === false) overrides.useCache = false;
  if (options.verbose) overrides.verbose = true;
  if (options.budget !== undefined)
    overrides.tokenBudget = Number.parseInt(options.budget, 10) || 0;
  if (options.concurrency !== undefined) {
    overrides.concurrency = Number.parseInt(options.concurrency, 10) || 4;
  }

  return { targetDir: options.dir || targetDir || process.cwd(), overrides, help: false };
}

export function createProgram(handlers: Handlers): Command {
  const program = new Command();
  program
    .name('philosophy-doc-gen')
    .description('представление о проекте, составленное командой авторских моделей')
    .enablePositionalOptions()
    .argument('[каталог]', 'проект для разбора')
    .addHelpText(
      'after',
      `
Результат: ${REPRESENTATION_DIR}/ в корне разбираемого проекта.
Окружение (.env): OPEN_AI_API_KEY, OPEN_AI_BASE_URL, LLM_MODEL_FAST, LLM_MODEL_HEAVY.
`,
    );
  addGenerateOptions(program);

  program.action(async (targetDir: string | undefined, options: GenerateOptions) => {
    if (!targetDir && !options.dir) {
      program.outputHelp();
      return;
    }
    await handlers.generate(generateArgs(targetDir, options));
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
    for (const key of ['dir', 'dry', 'cache', 'budget', 'concurrency', 'verbose'] as const) {
      const value = generate.getOptionValueSource(key) === 'cli' ? options[key] : rootOptions[key];
      if (value !== undefined) Object.assign(merged, { [key]: value });
    }
    await handlers.generate(generateArgs(targetDir, merged));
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
        const rootOptionNames = ['dir', 'dry', 'cache', 'budget', 'concurrency', 'verbose'];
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
