import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import type { CoreSettings } from '@cognidoc/contracts';
import { loadConfig, type Config, type GenerationMode } from '../../config';
import type { Being } from '../../types';
import type { SyncFileReader } from '../being/fileStore';
import { beingOf, createFsFileSource, preloadReader } from '../being/fsFileSource';

/** Менять при изменении семантики полного конвейера или его промптов. */
export const GENERATION_RULES_VERSION = 'generation.v3-claim-verification';

export type GenerationIdentity = {
  sourceFingerprint: string;
  configFingerprint: string;
  rulesVersion: string;
};

/** Публикуется вместе с документом: незавершённый прогон не становится готовым. */
export type GenerationMetadata = GenerationIdentity & {
  nodeGraph?: true;
  structuralOnly?: true;
  /** Отпечаток выбранного порта, если у него задана стабильная версия. */
  providerFingerprint?: string;
  fileFingerprints?: Record<string, string>;
  mode: GenerationMode;
  complete: boolean;
  dryRun: boolean;
  /** Пользовательский транспорт без providerFingerprint нельзя сравнить между процессами. */
  customProvider: boolean;
};

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export function fileFingerprint(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

/** Порядок обхода и время записи не влияют на идентичность прочитанного кода. */
export function sourceFingerprint(being: Being, store: SyncFileReader): string {
  const hash = createHash('sha256');
  const comparePath = (a: { relPath: string }, b: { relPath: string }) =>
    a.relPath < b.relPath ? -1 : Number(a.relPath !== b.relPath);
  for (const file of [...being.files].sort(comparePath)) {
    // Отдельная JSON-запись ограничивает промежуточную строку размером файла,
    // а JSON-экранирование отделяет текст от границы записи.
    hash
      .update(
        JSON.stringify([
          file.relPath,
          file.sizeBytes,
          file.isBinary,
          store.load(file)?.content ?? null,
        ]),
      )
      .update('\n');
  }
  hash.update(JSON.stringify([...being.skipped].sort(comparePath)));
  return hash.digest('hex');
}

export function generationIdentity(
  being: Being,
  store: SyncFileReader,
  config: Config,
): GenerationIdentity {
  return { sourceFingerprint: sourceFingerprint(being, store), ...analysisIdentity(config) };
}

/** Проверка настроек опубликованного графа без повторного сканирования исходников. */
export function inspectNodeGraphConfig(
  settings: CoreSettings,
  mode: GenerationMode = 'full',
): Omit<GenerationIdentity, 'sourceFingerprint'> {
  return analysisIdentity(loadConfig({ nodeGraph: true, mode }, settings));
}

function analysisIdentity(config: Config) {
  const executionOptions = new Set([
    'provider',
    'mode',
    'structuralOnly',
    ...(config.nodeGraph ? ['tokenBudget'] : []),
    'dryRun',
    'useCache',
    'verbose',
    'concurrency',
  ]);
  const analysisConfig = Object.fromEntries(
    Object.entries(config)
      .filter(([key]) => !executionOptions.has(key))
      .sort(([left], [right]) => left.localeCompare(right)),
  );
  return {
    configFingerprint: digest(analysisConfig),
    rulesVersion: config.nodeGraph ? 'node-graph.v4-anomalies' : GENERATION_RULES_VERSION,
  };
}

/** Проверка готового документа теми же правилами обхода, что и у генерации. */
export async function inspectGeneration(
  rootDir: string,
  settings: CoreSettings = {},
): Promise<GenerationIdentity> {
  const config = loadConfig({}, settings);
  const source = createFsFileSource(config.maxFileChars, config.chunkChars);
  const being = beingOf(
    await source.scan(resolve(rootDir), {
      hardFileCharLimit: config.hardFileCharLimit,
    }),
  );
  const store = await preloadReader(source, being);
  return generationIdentity(being, store, config);
}
