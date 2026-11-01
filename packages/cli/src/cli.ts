import { type ConfigOverrides } from '@cognidoc/core';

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

const COMMANDS = new Set(['generate']);

type ParsedArgs = { targetDir: string; overrides: ConfigOverrides; help: boolean };

export function parseArgs(argv: string[]): ParsedArgs {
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
