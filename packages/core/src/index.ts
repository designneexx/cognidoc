import 'dotenv/config';
import { existsSync, statSync } from 'node:fs';
import { resolve } from 'node:path';

import type { CorePorts, CoreSettings, FileSource } from '@cognidoc/contracts';
import { loadConfig, type ConfigOverrides } from './config';
import type { Provider } from './llm/provider';
import { logMessages } from './logMessages';
import { BudgetExceededError } from './system/io/budget';
import {
  configureLogger,
  endPhases,
  errorOutput,
  info,
  output,
  warn,
  withStderrLogger,
} from './system/io/logger';
import { conduct } from './system/orchestration/conductor';
import type { ConductorResult } from './system/orchestration/conductor';
import { withProjectGenerationLock } from './system/orchestration/generationLock';

export { prepareNodeFocus } from './system/nodeGraph/focus';
export { buildDeepNodePlan } from './system/nodeGraph/deepPlan';
export { addDeepContext } from './system/nodeGraph/deepContext';
export { prepareDeepNodeResearch, type DeepNodeOptions } from './system/orchestration/deepNode';
export type { CallContract } from './system/nodeGraph/callContract';

export type ParsedArgs = {
  targetDir: string;
  overrides: ConfigOverrides;
  help: boolean;
  /** Сохраняет stdout вызывающей программы для её собственного результата. */
  logToStderr?: boolean;
  /** Собственный провайдер; без него используется OpenAI. В режиме dry игнорируется. */
  provider?: Provider;
  /**
   * Настройки из `cognidoc.config.*`. Необязательны: без них конфигурация
   * собирается из окружения, как прежде. Провайдер отсюда подключается тем же
   * путём, что и `ports.llm`, — второго способа задать транспорт нет.
   */
  settings?: CoreSettings;
  /**
   * Источник файлов вместо диска. Необязателен: без него проект читается
   * с файловой системы, как прежде. Работает и в режиме dry.
   */
  files?: FileSource;
  /**
   * Порты для интеграции с внешними системами (БД, поиск, кэш).
   * Без них используются файловые адаптеры.
   */
  ports?: CorePorts;
};

async function main(params: ParsedArgs): Promise<ConductorResult> {
  const { targetDir, overrides, provider, files, ports, settings } = params;

  const rootDir = resolve(targetDir);
  // Каталог проверяется только для диска: внешний источник сам знает, что за
  // корнем стоит, и на файловой системе его может не быть вовсе.
  if (!files && !ports?.files && (!existsSync(rootDir) || !statSync(rootDir).isDirectory())) {
    throw new Error(`Не каталог: ${rootDir}`);
  }

  const config = loadConfig(overrides, settings ?? {});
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
  /**
   * Транспорт из конфига подключается портом, а не подменой `config.provider`:
   * порт уже умеет и учёт бюджета, и пустой ответ как ошибку. Явный `provider`
   * в аргументах важнее конфига — он пришёл от того, кто вызвал `run`.
   */
  const configuredLlm = provider ? undefined : settings?.llm;
  const configuredCustom = provider ? undefined : settings?.customLlm;
  const runPorts: CorePorts = {
    ...ports,
    ...(files ? { files } : {}),
    ...(configuredLlm ? { llm: configuredLlm } : {}),
    ...(configuredCustom ? { customLlm: configuredCustom } : {}),
  };
  if (!config.dryRun && (runPorts.llm || runPorts.customLlm)) {
    // Кэш не различает провайдеров: чужой ответ нельзя выдать за свой.
    config.useCache = false;
  }

  const result = await conduct(rootDir, config, runPorts);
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
  return result;
}

/** Программный запуск: ошибка остаётся ошибкой для вызывающего сервиса. */
export async function generate(params: ParsedArgs): Promise<ConductorResult> {
  const execute = async (): Promise<ConductorResult> => {
    try {
      return await main(params);
    } catch (error) {
      endPhases();
      throw error;
    }
  };
  const task = (): Promise<ConductorResult> =>
    params.logToStderr ? withStderrLogger(execute) : execute();
  if (params.files || params.ports?.files) return task();
  return withProjectGenerationLock(resolve(params.targetDir), task);
}

export async function run(params: ParsedArgs): Promise<void> {
  try {
    await generate(params);
  } catch (error: unknown) {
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

export { AuthorRole, ConfigOverrides, FAST_AUTHORS, loadConfig } from './config';
export type { GenerationMode } from './config';
export type { ConductorResult } from './system/orchestration/conductor';
export { inspectGeneration, inspectNodeGraphConfig } from './system/orchestration/generation';
export { analyseSelectedFiles, inspectSelectedFiles } from './system/orchestration/selected';
export type {
  SelectedFilesOptions,
  SelectedFilesIdentity,
  SelectedAnalysisResult,
} from './system/orchestration/selected';
export type { DocPage } from './system/emit/documentation';
export type { GenerationIdentity, GenerationMetadata } from './system/orchestration/generation';
export { withProjectGenerationLock } from './system/orchestration/generationLock';
export { withPublicationProgress } from './system/io/publicationProgress';
export { ContextWindowExceededError } from './llm/contextWindow';
export type { CompletionRequest, CompletionResult, Provider } from './llm/provider';
export type { Shape } from './system/io/json';
export type {
  CorePorts,
  CoreSettings,
  CustomLlmMessage,
  CustomLlmProvider,
  CustomLlmRequest,
  CustomLlmResponse,
  FileSource,
  LlmProvider,
  LlmRequest,
  LlmResponse,
  OutputSink,
  QuestionResolver,
  ResponseCache,
  SearchProvider,
  StorageProvider,
} from '@cognidoc/contracts';
export { createFsFileSource } from './system/being/fsFileSource';
export { createFsCache, createInMemoryCache } from './system/io/fsCache';
export { createFsOutputSink, createInMemoryOutputSink } from './system/io/fsOutputSink';
export { createFsStorage, createInMemoryStorage } from './system/io/fsStorage';
export { NODE_RESEARCH_VERSION } from './authors/nodeResearch';
export { researchNode, type NodeResearchOptions } from './system/orchestration/researchNode';
