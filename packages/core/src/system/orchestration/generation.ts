import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import type { CoreSettings } from '@cognidoc/contracts';
import { loadConfig, type Config, type GenerationMode } from '../../config';
import type { Being } from '../../types';
import type { SyncFileReader } from '../being/fileStore';
import { beingOf, createFsFileSource, preloadReader } from '../being/fsFileSource';

/** Менять при изменении семантики полного конвейера или его промптов. */
export const GENERATION_RULES_VERSION = 'generation.v2-context-budget';

export type GenerationIdentity = {
  sourceFingerprint: string;
  configFingerprint: string;
  rulesVersion: string;
};

/** Публикуется вместе с документом: незавершённый прогон не становится готовым. */
export type GenerationMetadata = GenerationIdentity & {
  fileFingerprints?: Record<string, string>;
  mode: GenerationMode;
  complete: boolean;
  dryRun: boolean;
  /** Функцию транспорта нельзя надёжно сравнить между процессами. */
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
  const executionOptions = new Set([
    'apiKey',
    'provider',
    'mode',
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
    sourceFingerprint: sourceFingerprint(being, store),
    configFingerprint: digest(analysisConfig),
    rulesVersion: GENERATION_RULES_VERSION,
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
