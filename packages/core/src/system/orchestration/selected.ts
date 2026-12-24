import { createHash } from 'node:crypto';
import { readFile, realpath, stat } from 'node:fs/promises';
import { basename, extname, isAbsolute, relative, resolve, sep } from 'node:path';
import type { CoreSettings } from '@cognidoc/contracts';
import type { AuthorContext } from '../../authors/types';
import { loadConfig } from '../../config';
import { createProvider, type Provider } from '../../llm/provider';
import { createSyntaxIndex } from '../../syntax/index';
import type { Being, FileRepresentation } from '../../types';
import { FileStore, type LoadedFile, type SyncFileReader } from '../being/fileStore';
import { isReadableSelectedPath, renderTree } from '../being/fsScanner';
import { buildSymbolIndex } from '../being/symbolIndex';
import { computeClaimMetrics } from '../claims';
import { buildDocumentation, type DocPage } from '../emit/documentation';
import { buildDependencyGraph } from '../graph/importGraph';
import { computeTopology, indexComponentsByFile } from '../graph/topology';
import { abortable, throwIfAborted } from '../io/abort';
import { Budget } from '../io/budget';
import { Cache, RunArtifacts } from '../io/cache';
import { createFsCache } from '../io/fsCache';
import { createInMemoryOutputSink } from '../io/fsOutputSink';
import { endPhases, itemDone, itemStarted, phase, withProgressScope } from '../io/logger';
import { contextsOf, discover, runAnatomist } from './anatomy';
import { verifyAllClaims } from './claimVerification';
import { analyseComponent } from './componentAnalysis';
import { runEpistemologist } from './epistemology';
import { generationIdentity, fileFingerprint } from './generation';
import { resolveQuestions } from './questionResolution';
import { applyRoles } from './roles';
import { traceBoundaries } from './run/boundary';
import { applyRelations } from './run/enrichment';

export type SelectedFilesOptions = {
  rootDir: string;
  paths: string[];
  /** Только эти дополнительные файлы разрешено читать для контекста. */
  contextPaths?: string[];
  settings?: CoreSettings;
  signal?: AbortSignal;
  /** Ожидание продолжения перед следующим автором; отмена остаётся через signal. */
  checkpoint?: () => Promise<void>;
};

export type SelectedFilesIdentity = {
  /** Хеш каждого прочитанного файла, включая явно переданный контекст. */
  fingerprints: Record<string, string>;
  configFingerprint: string;
  rulesVersion: string;
};

export type SelectedAnalysisResult = SelectedFilesIdentity & {
  pages: Record<string, DocPage>;
  complete: boolean;
  failures: string[];
  usage: ReturnType<Budget['snapshot']>;
};

function within(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/** Читаются только явно выбранные пути; обхода дерева и поиска соседей нет. */
export async function readSelection(
  options: SelectedFilesOptions,
  missingContext?: Set<string>,
): Promise<{
  being: Being;
  store: SyncFileReader;
  config: ReturnType<typeof loadConfig>;
  selected: Set<string>;
  identity: SelectedFilesIdentity;
}> {
  throwIfAborted(options.signal);
  if (options.paths.length === 0) throw new Error('Не выбраны файлы для анализа');
  const rootDir = await realpath(options.rootDir);
  const config = loadConfig({ mode: 'full' }, options.settings);
  const selected = new Set(options.paths.map((path) => path.replace(/\\/g, '/')));
  const paths = [
    ...new Set([
      ...selected,
      ...(options.contextPaths ?? []).map((path) => path.replace(/\\/g, '/')),
    ]),
  ].sort();
  const loaded = new Map<string, LoadedFile>();
  async function load(path: string) {
    throwIfAborted(options.signal);
    if (
      isAbsolute(path) ||
      path.includes(':') ||
      path.split('/').some((part) => !part || part === '.' || part === '..') ||
      !isReadableSelectedPath(path)
    )
      throw new Error(`Недопустимый путь исходника: ${path}`);
    const lexical = resolve(rootDir, path);
    if (!within(rootDir, lexical)) throw new Error(`Путь вне проекта: ${path}`);
    const absolute = await realpath(lexical);
    if (!within(rootDir, absolute) || !isReadableSelectedPath(relative(rootDir, absolute))) {
      throw new Error(`Ссылка ведёт за пределы исходников проекта: ${path}`);
    }
    const metadata = await stat(absolute);
    if (!metadata.isFile() || metadata.size > config.hardFileCharLimit) {
      throw new Error(`Файл недоступен для анализа или слишком велик: ${path}`);
    }
    const content = await readFile(absolute, { encoding: 'utf8', signal: options.signal });
    throwIfAborted(options.signal);
    if (content.includes('\0') || Buffer.byteLength(content) > config.hardFileCharLimit) {
      throw new Error(`Файл не является допустимым текстовым исходником: ${path}`);
    }
    const node = {
      id: createHash('sha256').update(path).digest('hex').slice(0, 16),
      relPath: path,
      absPath: absolute,
      name: basename(path),
      ext: extname(path),
      sizeBytes: Buffer.byteLength(content),
      isBinary: false,
      lastModified: metadata.mtime.toISOString(),
    };
    loaded.set(node.id, {
      node,
      content,
      contentHash: fileFingerprint(content),
      lineCount: content.split('\n').length,
      truncated: false,
    });
  }
  for (const path of paths) {
    try {
      await load(path);
    } catch (error) {
      throwIfAborted(options.signal);
      if (!missingContext || selected.has(path)) throw error;
      missingContext.add(path);
    }
  }
  const files = [...loaded.values()].map((file) => file.node);
  const being: Being = { rootDir, files, skipped: [], tree: renderTree(files) };
  const chunks = new FileStore(config.maxFileChars, config.chunkChars);
  const store: SyncFileReader = {
    load: (node) => loaded.get(node.id) ?? null,
    chunk: (file) => chunks.chunk(file),
  };
  const identity = generationIdentity(being, store, config);
  const fingerprints = Object.fromEntries(
    [...loaded.values()].map((file) => [file.node.relPath, file.contentHash]),
  );
  return {
    being,
    store,
    config,
    selected,
    identity: {
      fingerprints,
      configFingerprint: identity.configFingerprint,
      rulesVersion: identity.rulesVersion,
    },
  };
}

export async function inspectSelectedFiles(
  options: SelectedFilesOptions,
): Promise<SelectedFilesIdentity> {
  return (await readSelection(options)).identity;
}

/**
 * Полноценные авторы работают над выбранными компонентами и явно разрешённым
 * контекстом. Общего conduct, глобального синтеза и публикации проекта здесь нет.
 */
export async function analyseSelectedFiles(
  options: SelectedFilesOptions & { provider?: Provider },
): Promise<SelectedAnalysisResult> {
  return withProgressScope(async () => {
    try {
      return await analyseSelection(options);
    } finally {
      endPhases();
    }
  });
}

async function analyseSelection(
  options: SelectedFilesOptions & { provider?: Provider },
): Promise<SelectedAnalysisResult> {
  const { being, store, config, selected, identity } = await readSelection(options);
  if (!options.settings?.llm && !options.settings?.customLlm) config.provider = options.provider;
  const custom = Boolean(options.provider || options.settings?.llm || options.settings?.customLlm);
  const budget = new Budget(config.tokenBudget);
  const failures: string[] = [];
  const transport = createProvider(
    config,
    budget,
    options.settings?.llm,
    options.settings?.customLlm,
  );
  const author: AuthorContext = {
    config,
    signal: options.signal,
    provider: {
      async complete(request) {
        if (options.checkpoint) await abortable(options.checkpoint(), options.signal);
        throwIfAborted(options.signal);
        const response = await transport.complete(request);
        throwIfAborted(options.signal);
        if (options.checkpoint) await abortable(options.checkpoint(), options.signal);
        throwIfAborted(options.signal);
        return response;
      },
    },
    budget,
    cache: new Cache(createFsCache(being.rootDir, config.useCache && !custom)),
    artifacts: new RunArtifacts(createInMemoryOutputSink()),
    onFailure: (role, error) =>
      failures.push(`${role}: ${error instanceof Error ? error.message : String(error)}`),
  };
  const syntax = createSyntaxIndex();
  const { graph } = buildDependencyGraph(being, store, syntax);
  const topology = computeTopology(
    being.files.map((file) => file.id),
    graph,
  );
  const fileById = new Map(being.files.map((file) => [file.id, file]));
  const fileByPath = new Map(being.files.map((file) => [file.relPath, file]));
  const componentByFile = indexComponentsByFile(topology);
  const index = buildSymbolIndex(being, store, { usageLimit: config.inquiryUsageLimit });
  const representations = new Map<string, FileRepresentation>();
  const deps = {
    being,
    store,
    graph,
    topology,
    fileById,
    fileByPath,
    componentByFile,
    representations,
    index,
  };
  const context = being.files
    .filter((file) => !selected.has(file.relPath))
    .map(
      (file) => `=== ${file.relPath} ===\n${FileStore.withLineNumbers(store.load(file)!.content)}`,
    )
    .join('\n\n');
  const components = topology.layers
    .flat()
    .filter((component) => component.fileIds.some((id) => selected.has(fileById.get(id)!.relPath)));
  phase(1, 'Инженер: разбор выбранных файлов', components.length);
  for (const component of components) {
    throwIfAborted(options.signal);
    const name = component.fileIds.map((id) => fileById.get(id)!.relPath).join(', ');
    const startedAt = Date.now();
    itemStarted(name);
    const representation = await analyseComponent(author, component, deps, context || undefined);
    representations.set(component.id, representation);
    itemDone(name, Date.now() - startedAt);
  }
  const withQuestions = [...representations.values()].filter(
    (representation) => representation.openQuestions.length > 0,
  );
  phase(2, 'Разрешитель: вопросы выбранных файлов', withQuestions.length);
  for (const representation of withQuestions) {
    throwIfAborted(options.signal);
    const resolution = await resolveQuestions(author, representation, deps, {});
    representation.resolved = resolution.answers;
  }
  throwIfAborted(options.signal);
  phase(3, 'Философ-эпистемолог: выбранные файлы');
  const verdicts = await runEpistemologist(author, {
    representations,
    topology,
    graph,
    fileById,
    componentByFile,
  });
  throwIfAborted(options.signal);
  const discovered = discover(representations, {
    representations,
    being,
    store,
    graph,
    fileById,
    syntax,
  });
  const contexts = contextsOf(discovered, {
    index,
    being,
    graph,
    usageLimit: config.inquiryUsageLimit,
  });
  phase(4, 'Анатом: сущности выбранных файлов', discovered.length);
  const anatomy = await runAnatomist(author, {
    representations,
    being,
    store,
    graph,
    fileById,
    syntax,
    discovered,
    contexts,
    capabilities: [],
    presupposesOf: (representation) => ({
      presupposes: verdicts.get(representation.componentId)?.presupposes ?? [],
      placement: verdicts.get(representation.componentId)?.reason ?? '',
    }),
  });
  for (const [representation, payload] of anatomy.roles) {
    applyRoles(new Map([[representation.relPaths.join(','), representation]]), [], payload);
  }
  applyRelations(discovered, contexts);
  throwIfAborted(options.signal);
  const candidates = [...representations.values()].flatMap((representation) =>
    representation.claims.map((claim) => ({
      claim,
      componentId: representation.componentId,
      relPaths: representation.relPaths,
      primacy: verdicts.get(representation.componentId)?.primacy ?? 0.5,
    })),
  );
  phase(5, 'Критик: утверждения выбранных файлов');
  const outcomes = await verifyAllClaims(author, { candidates, being, store });
  for (const { claim, verdict } of outcomes) claim.verdict = verdict;
  throwIfAborted(options.signal);
  phase(6, 'Критик: связи выбранных файлов');
  const boundaries = await traceBoundaries(author, { being, store, representations });
  throwIfAborted(options.signal);
  const layerOfFile = new Map<string, number>();
  topology.layers.forEach((layer, number) =>
    layer.forEach((component) => component.fileIds.forEach((id) => layerOfFile.set(id, number))),
  );
  const document = buildDocumentation({
    documented: being.files.filter((file) => selected.has(file.relPath)),
    graph,
    capabilities: [],
    metrics: computeClaimMetrics(candidates.map(({ claim }) => claim)),
    representations,
    verdicts,
    componentByFile,
    fileById,
    layerOfFile,
    synthesis: [],
    layerCount: topology.layers.length,
    overview: '',
    projectName: basename(being.rootDir),
    purpose: '',
    rootDir: being.rootDir,
    boundaries,
  });
  return {
    ...identity,
    pages: document.pages,
    complete: failures.length === 0,
    failures,
    usage: budget.snapshot(),
  };
}
