import { existsSync, statSync } from 'node:fs';
import { resolve } from 'node:path';

import { loadConfig, type ConfigOverrides } from './config';
import type { Provider } from './llm/provider';
import { logMessages } from './logMessages';
import { BudgetExceededError } from './system/io/budget';
import { configureLogger, endPhases, errorOutput, info, output, warn } from './system/io/logger';
import { conduct } from './system/orchestration/conductor';

type ParsedArgs = {
  targetDir: string;
  overrides: ConfigOverrides;
  help: boolean;
  /** Собственный провайдер; без него используется OpenAI. В режиме dry игнорируется. */
  provider?: Provider;
};

async function main(params: ParsedArgs): Promise<void> {
  const { targetDir, overrides, provider } = params;

  const rootDir = resolve(targetDir);
  if (!existsSync(rootDir) || !statSync(rootDir).isDirectory()) {
    throw new Error(`Не каталог: ${rootDir}`);
  }

  const config = loadConfig(overrides);
  if (provider && !config.dryRun) {
    config.provider = provider;
    // Ключи кэша не различают провайдеров: старые ответы нельзя выдавать за новые.
    config.useCache = false;
  }
  configureLogger({ verbose: config.verbose });

  output(logMessages.project(rootDir));
  if (config.dryRun) {
    output(logMessages.dryRun);
  } else {
    output(logMessages.models(config.models.fast, config.models.heavy));
  }
  if (config.tokenBudget > 0) output(logMessages.budget(config.tokenBudget));

  const started = Date.now();
  const result = await conduct(rootDir, config);
  const elapsed = ((Date.now() - started) / 1000).toFixed(1);

  const { usage } = result;
  output(
    logMessages.completed({
      elapsed,
      representationDir: result.representationDir,
      documentPath: result.documentPath,
      artifactsPath: result.artifactsPath,
      calls: usage.calls,
      cacheHits: usage.cacheHits,
      totalTokens: usage.totalTokens,
      promptTokens: usage.promptTokens,
      completionTokens: usage.completionTokens,
    }),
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
      info(logMessages.budgetAdvice);
    } else {
      warn(error instanceof Error ? error.message : String(error));
      if (process.env['COGNIDOC_TRACE'] && error instanceof Error) {
        errorOutput(`${error.stack}`);
      }
    }
  }
}

export { AuthorRole, ConfigOverrides, loadConfig } from './config';
export type { CompletionRequest, CompletionResult, Provider } from './llm/provider';
export type { Shape } from './system/io/json';
