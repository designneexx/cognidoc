import { existsSync, statSync } from 'node:fs';
import { resolve } from 'node:path';

import { loadConfig, type ConfigOverrides } from './config';
import { REPRESENTATION_DIR } from './system/emit/paths';
import { BudgetExceededError } from './system/io/budget';
import { configureLogger, endPhases, info, warn } from './system/io/logger';
import { conduct } from './system/orchestration/conductor';


type ParsedArgs = { targetDir: string; overrides: ConfigOverrides; help: boolean };


async function main(params: ParsedArgs): Promise<void> {
  const { targetDir, overrides } = params;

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
