import { existsSync, statSync } from 'node:fs';
import { resolve } from 'node:path';

import { loadConfig, type ConfigOverrides } from './config';
import { REPRESENTATION_DIR } from './system/emit/paths';
import { BudgetExceededError } from './system/io/budget';
import { configureLogger, endPhases, info, warn } from './system/io/logger';
import { conduct } from './system/orchestration/conductor';

const USAGE = `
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
  ${REPRESENTATION_DIR}/documentation.json
      опубликованная документация: части системы по смысловым категориям,
      их связи и утверждения, прошедшие проверку. Показывается пакетом
      @cognidoc/web-docs — отдельных markdown-страниц больше не создаётся.

Окружение (.env):
  OPEN_AI_API_KEY    ключ
  OPEN_AI_BASE_URL   адрес совместимого с OpenAI API
  LLM_MODEL_FAST     модель для разбора по файлам (по умолчанию gpt-5.4-nano)
  LLM_MODEL_HEAVY    модель для синтеза, сверки и письма (по умолчанию = FAST)
`;

const COMMANDS = new Set(['generate']);

type ParsedArgs = { targetDir: string; overrides: ConfigOverrides; help: boolean };

function parseArgs(argv: string[]): ParsedArgs {
  const overrides: ConfigOverrides = {};
  let targetDir = '';
  let help = false;
  let sawCommand = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;

    switch (arg) {
      case '--dir':
        targetDir = argv[++i] ?? '';
        if (!targetDir) throw new Error('--dir требует путь к каталогу');
        break;
      case '--dry':
        overrides.dryRun = true;
        break;
      case '--no-cache':
        overrides.useCache = false;
        break;
      case '-v':
      case '--verbose':
        overrides.verbose = true;
        break;
      case '-h':
      case '--help':
        help = true;
        break;
      case '--budget':
        overrides.tokenBudget = Number.parseInt(argv[++i] ?? '', 10) || 0;
        break;
      case '--concurrency':
        overrides.concurrency = Number.parseInt(argv[++i] ?? '', 10) || 4;
        break;
      default:
        if (arg.startsWith('-')) throw new Error(`Неизвестная опция: ${arg}`);
        if (COMMANDS.has(arg)) {
          sawCommand = true;
          break;
        }
        // Путь без флага тоже принимаем: короче и привычнее для разового запуска.
        if (!targetDir) targetDir = arg;
    }
  }

  if (!sawCommand && !help && !targetDir) help = true;

  return { targetDir: targetDir || process.cwd(), overrides, help };
}

async function main(params: ParsedArgs): Promise<void> {
  const { targetDir, overrides, help } = params;

  if (help) {
    process.stdout.write(USAGE);
    return;
  }

  const rootDir = resolve(targetDir);
  if (!existsSync(rootDir) || !statSync(rootDir).isDirectory()) {
    throw new Error(`Не каталог: ${rootDir}`);
  }

  const config = loadConfig(overrides);
  configureLogger({ verbose: config.verbose });

  process.stdout.write(`\nПроект: ${rootDir}\n`);
  if (config.dryRun) {
    process.stdout.write('Режим: сухой прогон, обращений к модели не будет\n');
  } else {
    process.stdout.write(
      `Модели: ${config.models.fast} (разбор) / ${config.models.heavy} (синтез)\n`,
    );
  }
  if (config.tokenBudget > 0) process.stdout.write(`Бюджет: ${config.tokenBudget} токенов\n`);

  const started = Date.now();
  const result = await conduct(rootDir, config);
  const elapsed = ((Date.now() - started) / 1000).toFixed(1);

  const { usage } = result;
  process.stdout.write(
    [
      '',
      `Готово за ${elapsed}s`,
      `Представление: ${result.representationDir}`,
      `Документация:  ${result.documentPath}`,
      `Артефакты:     ${result.artifactsPath}`,
      `Вызовов:       ${usage.calls}, из кэша ${usage.cacheHits}`,
      `Токенов:       ${usage.totalTokens} (промпт ${usage.promptTokens}, ответ ${usage.completionTokens})`,
      '',
    ].join('\n'),
  );
}

export async function run(params: ParsedArgs): Promise<void> {
  try {
    await main(params);
  } catch (error: unknown) {
    endPhases();

    // Ненулевой код обязателен. Без него npm считает прогон успешным и
    // запускает postgenerate:jsdoc, который поднимает фронт поверх
    // несуществующей документации: пользователь видит пустое приложение
    // и ни одной причины, почему оно пустое.
    process.exitCode = 1;

    if (error instanceof BudgetExceededError) {
      warn(error.message);
      info('Поднимите --budget или запустите повторно: уже посчитанное возьмётся из кэша.');
    } else {
      warn(error instanceof Error ? error.message : String(error));
      if (process.env['COGNIDOC_TRACE'] && error instanceof Error) {
        process.stderr.write(`${error.stack}\n`);
      }
    }
  }
}

export { ConfigOverrides, loadConfig } from './config';
