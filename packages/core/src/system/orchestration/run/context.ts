import { resolve } from 'node:path';
import type { CorePorts, OutputSink, SnapshotKind, StorageProvider } from '@cognidoc/contracts';
import type { AuthorContext } from '../../../authors/types';
import type { Config } from '../../../config';
import { createDryProvider, createProvider } from '../../../llm/provider';
import { createSyntaxIndex, type SyntaxIndex } from '../../../syntax/index';
import type { ArchitectView, Being } from '../../../types';
import type { SyncFileReader } from '../../being/fileStore';
import { beingOf, createFsFileSource, preloadReader } from '../../being/fsFileSource';
import { renderTree } from '../../being/fsScanner';
import { Budget } from '../../io/budget';
import { createAuthorCache, RunArtifacts } from '../../io/cache';
import { createFsOutputSink } from '../../io/fsOutputSink';
import { createFsStorage } from '../../io/fsStorage';
import { configureProgress, phase } from '../../io/logger';
import { createFingerprint, createSnapshot } from '../../io/snapshots';
import { NodeMetrics } from '../../nodeGraph/metrics';
import { prepareNodeSyntax } from '../../nodeGraph/structureCache';
import {
  generationIdentity,
  type GenerationIdentity,
  type GenerationMetadata,
} from '../generation';

/**
 * Веса фаз для общего процента. Это не измерение, а порядок величин: разбор
 * по файлам и свёртка групп стоят почти всего прогона, остальное — доли.
 * Индекс в массиве равен номеру фазы.
 */
const PHASE_WEIGHTS = [1, 2, 1, 40, 12, 14, 16, 5, 3, 18, 3, 10, 2, 4, 1];

export type ConductorResult = {
  /** Файл совпал с завершённым прогоном, повторно сверена только публикация. */
  reused?: true;
  generation: GenerationMetadata;
  documentPath: string;
  representationDir: string;
  view: ArchitectView;
  artifactsPath: string;
  usage: ReturnType<Budget['snapshot']>;
};

/**
 * Всё, что живёт весь прогон: конфигурация, порты, бюджет и прочитанный проект.
 *
 * Собирается один раз в начале и дальше только читается. Знание, которое
 * копится по фазам, сюда не кладётся — оно передаётся явно, чтобы по
 * сигнатуре этапа было видно, от каких фаз он зависит.
 */
export type RunContext = {
  generation: GenerationIdentity;
  failures: string[];
  config: Config;
  ports: CorePorts;
  budget: Budget;
  nodeMetrics?: NodeMetrics;
  author: AuthorContext;
  artifacts: RunArtifacts;
  output: OutputSink;
  storage: StorageProvider;
  being: Being;
  store: SyncFileReader;
  /**
   * Разбор исходников за прогон.
   *
   * Создаётся здесь, потому что им пользуются разные фазы: граф зависимостей,
   * Анатом и методы. Один файл разбирается один раз, и все видят одно дерево,
   * а не три разных мнения о нём.
   */
  syntax: SyntaxIndex;
};

/**
 * Начало прогона и фаза 0: провайдер, прочитанный проект и адаптеры портов.
 * Без внешнего порта подставляется файловый — поведение прежнее.
 */
export type RunInputs = Omit<RunContext, 'syntax'>;

export async function readRunInputs(
  rootDir: string,
  config: Config,
  ports: CorePorts,
): Promise<RunInputs> {
  const nodeMetrics = config.nodeGraph ? new NodeMetrics() : undefined;
  const budget = new Budget(config.tokenBudget, nodeMetrics);
  const provider = config.dryRun
    ? createDryProvider()
    : createProvider(config, budget, ports.llm, ports.customLlm);
  configureProgress(
    config.structuralOnly
      ? [6, 14, 22, 5, 4, 0, 0, 0, 0, 4, 12, 0, 10, 15, 8]
      : config.nodeGraph
        ? [1, 2, 4, 8, 70, 2, 0, 0, 0, 5, 2, 0, 2, 3, 1]
        : PHASE_WEIGHTS,
  );

  phase(0, 'Бытие: файловая структура');
  const fileSource = ports.files ?? createFsFileSource(config.maxFileChars, config.chunkChars);
  const scanned = await fileSource.scan(rootDir, { hardFileCharLimit: config.hardFileCharLimit });
  const being = beingOf(scanned);
  if (config.nodeGraph) {
    // У внешних документов есть свой projectId, даже если их положили в рабочий каталог.
    const pathKey = (path: string) => {
      const absolute = resolve(being.rootDir, path);
      return process.platform === 'win32' ? absolute.toLowerCase() : absolute;
    };
    const external = new Set(
      (config.nodeOptions?.projects ?? []).flatMap((peer) =>
        [...(peer.graph ? [peer.graph] : []), ...(peer.contracts ?? [])].map(pathKey),
      ),
    );
    const inputs = being.files.filter(
      (file) =>
        !file.relPath.split('/').includes('.token-optimizer') &&
        !external.has(pathKey(file.relPath)),
    );
    if (inputs.length !== being.files.length) {
      being.files = inputs;
      being.tree = renderTree(inputs);
    }
  }
  const store = await preloadReader(fileSource, being);

  const cache = createAuthorCache(being.rootDir, config, ports);
  const output = ports.output ?? createFsOutputSink(being.rootDir);
  const artifacts = new RunArtifacts(output);
  const storage = ports.storage ?? createFsStorage(being.rootDir);
  const failures: string[] = [];
  const author: AuthorContext = {
    config,
    provider,
    budget,
    cache,
    artifacts,
    onFailure: (role) => {
      failures.push(role);
    },
  };

  return {
    generation: generationIdentity(being, store, config),
    failures,
    config,
    ports,
    budget,
    ...(nodeMetrics && { nodeMetrics }),
    author,
    artifacts,
    output,
    storage,
    being,
    store,
  };
}

/** При совпадении готового документа не загружаем деревья даже из кэша. */
export async function prepareRun(inputs: RunInputs): Promise<RunContext> {
  const { config, being, store, storage } = inputs;
  return {
    ...inputs,
    syntax: config.nodeGraph
      ? await prepareNodeSyntax(being, store, storage, config.useCache)
      : createSyntaxIndex(),
  };
}

export async function openRun(
  rootDir: string,
  config: Config,
  ports: CorePorts,
): Promise<RunContext> {
  return prepareRun(await readRunInputs(rootDir, config, ports));
}

/** Снимок этапа в хранилище: отпечаток входов считается здесь, а не у каждого этапа. */
export async function saveSnapshot(
  run: RunContext,
  kind: SnapshotKind,
  inputs: { values: string[] | object; rules: string },
  payload: unknown,
): Promise<void> {
  await run.storage.save(
    createSnapshot({
      kind,
      projectId: run.being.rootDir,
      fingerprint: createFingerprint(inputs.values, inputs.rules),
      payload,
    }),
  );
}
