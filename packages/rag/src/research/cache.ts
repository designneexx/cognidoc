import { createHash, randomUUID } from 'node:crypto';
import { estimateCodeLines, type CoreSettings } from '@cognidoc/contracts';
import { analyseSelectedFiles, inspectSelectedFiles } from '@cognidoc/core';
import type { RunControl } from '../chat/control';
import type { RawDocumentation, RawPage } from '../corpus/types';
import type { FileResearchEntry, ResearchStore } from '../index-store/research-store';
import { readResearchFile, researchPath, sourcePage, type ReadFile } from './files';
import { shareResearch } from './shared';

type Documented = { page: RawPage; level: 'source' | 'analysis' };
export type ResearchFile = ReadFile &
  Documented & {
    codeLines?: number;
    reused: boolean;
    /** Фактический контекст этого документа; не объединение контекстов прежних анализов. */
    dependencies: Record<string, string>;
    /** Неполный авторский разбор заменён чтением исходника; это не готовая документация. */
    limitation?: string;
  };
type CacheOptions = {
  rootDir: string;
  store: ResearchStore;
  settings: CoreSettings;
  initial?: RawDocumentation;
};
type Fingerprints = Record<string, string>;

function documented(value: unknown): Documented | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const item = value as Partial<Documented>;
  return item.page?.relPath && (item.level === 'source' || item.level === 'analysis')
    ? (item as Documented)
    : undefined;
}

function hashContext(value: Fingerprints): string {
  return createHash('sha256')
    .update(JSON.stringify(Object.entries(value).sort()))
    .digest('hex');
}

function includesHashes(actual: Fingerprints, expected: Fingerprints): boolean {
  return Object.entries(expected).every(([path, hash]) => actual[path] === hash);
}

/** Документация файла переиспользуется только с тем же исходником и известным контекстом. */
export function createFileResearch(options: CacheOptions) {
  const shared = shareResearch<ResearchFile>();
  const graph = options.initial?.nodeGraph;
  const published = new Map<string, number>();
  for (const node of graph?.nodes ?? []) {
    if (
      !node.external &&
      node.projectId === graph?.projectId &&
      (node.kind === 'файл' || node.kind === 'file') &&
      typeof node.codeLines === 'number' &&
      Number.isSafeInteger(node.codeLines) &&
      node.codeLines >= 0
    )
      published.set(node.relPath, node.codeLines);
  }
  const namespace = options.settings.llm || options.settings.customLlm ? randomUUID() : '';
  return async (
    path: string,
    analyse: boolean,
    context: string[],
    control: RunControl,
    expectedContext?: Fingerprints,
  ): Promise<ResearchFile> => {
    await control.checkpoint();
    const read = await readResearchFile(options.rootDir, path, control.signal);
    const current = options.initial?.generation?.fileFingerprints?.[read.path] === read.fingerprint;
    const file = {
      ...read,
      codeLines:
        (current ? published.get(read.path) : undefined) ?? estimateCodeLines(read.text, read.path),
    };
    const contextPaths = analyse
      ? [...new Set(context.map(researchPath))].filter((item) => item !== file.path).sort()
      : [];
    await control.checkpoint();
    const identity = await inspectSelectedFiles({
      rootDir: options.rootDir,
      paths: [file.path],
      contextPaths,
      settings: options.settings,
      signal: control.signal,
    });
    if (identity.fingerprints[file.path] !== file.fingerprint) throw changed(file.path);
    // После проверки пути и отпечатка ядром адреса и карточки сверяет
    // createNodeResearch. Не смешиваем их с анализом из файлового кэша.
    if (options.initial?.generation?.nodeGraph) {
      return { ...file, page: sourcePage(file), level: 'source', dependencies: {}, reused: false };
    }
    const requested = Object.fromEntries(
      contextPaths.map((item) => [item, identity.fingerprints[item]!]),
    );
    if (
      contextPaths.some((item) => !requested[item]) ||
      (analyse && expectedContext && !includesHashes(requested, expectedContext))
    )
      throw changed(file.path);
    const configFingerprint = `${identity.configFingerprint}${namespace}`;
    const key = JSON.stringify([
      file.path,
      file.fingerprint,
      configFingerprint,
      analyse,
      hashContext(requested),
    ]);
    return shared(key, control, async (signal, checkpoint) => {
      const previous = await options.store.getFile(file.path);
      const ready =
        previous &&
        reusable(previous, file, analyse, configFingerprint, identity.rulesVersion, requested);
      if (
        previous &&
        ready &&
        (await snapshotCurrent(options, file, previous.dependencies, signal))
      ) {
        await checkpoint();
        await assertSnapshot(options, file, previous.dependencies, signal);
        // Старый кэш мог содержать обрезанный абзац README. Прямые сведения дёшево
        // обновляются в ответе из того же снимка. Запись здесь могла бы затереть
        // авторскую документацию параллельно завершившегося анализа.
        const refreshed = ready.level === 'source' ? { ...ready, page: sourcePage(file) } : ready;
        return { ...file, ...refreshed, dependencies: { ...previous.dependencies }, reused: true };
      }
      await assertSnapshot(options, file, requested, signal);
      const document = analyse
        ? await analyseFile(options, file, contextPaths, requested, signal, checkpoint)
        : { ...file, page: sourcePage(file), level: 'source' as const, dependencies: {} };
      // Пауза могла длиться долго: проверяем заново после неё, перед записью и ответом.
      await checkpoint();
      await assertSnapshot(options, file, document.dependencies, signal);
      // Неудачный разбор с большим контекстом не стирает готовый разбор той же версии файла.
      if (
        'limitation' in document &&
        document.limitation &&
        previous?.key.fileFingerprint === file.fingerprint &&
        documented(previous.documentation)?.level === 'analysis'
      )
        return { ...document, reused: false };
      await options.store.putFile({
        key: {
          path: file.path,
          fileFingerprint: file.fingerprint,
          configFingerprint,
          contextFingerprint: hashContext(document.dependencies),
        },
        documentation: { page: document.page, level: document.level },
        dependencies: document.dependencies,
        rulesVersion: identity.rulesVersion,
      });
      return { ...document, reused: false };
    });
  };
}

function reusable(
  entry: FileResearchEntry,
  file: ReadFile,
  analyse: boolean,
  configFingerprint: string,
  rulesVersion: string,
  requested: Fingerprints,
): Documented | undefined {
  const value = documented(entry.documentation);
  return value &&
    value.page.relPath === file.path &&
    entry.key.fileFingerprint === file.fingerprint &&
    entry.key.configFingerprint === configFingerprint &&
    entry.rulesVersion === rulesVersion &&
    entry.key.contextFingerprint === hashContext(entry.dependencies) &&
    (!analyse || value.level === 'analysis') &&
    includesHashes(entry.dependencies, requested)
    ? value
    : undefined;
}

async function snapshotCurrent(
  options: CacheOptions,
  file: ReadFile,
  dependencies: Fingerprints,
  signal: AbortSignal,
): Promise<boolean> {
  try {
    const current = await inspectSelectedFiles({
      rootDir: options.rootDir,
      paths: [file.path],
      contextPaths: Object.keys(dependencies),
      settings: options.settings,
      signal,
    });
    return includesHashes(current.fingerprints, { ...dependencies, [file.path]: file.fingerprint });
  } catch {
    signal.throwIfAborted();
    return false;
  }
}

async function assertSnapshot(
  options: CacheOptions,
  file: ReadFile,
  dependencies: Fingerprints,
  signal: AbortSignal,
): Promise<void> {
  if (!(await snapshotCurrent(options, file, dependencies, signal))) throw changed(file.path);
}

function changed(path: string): Error {
  return new Error(
    `Исходник или контекст ${path} изменился во время исследования; повторите вопрос`,
  );
}

async function analyseFile(
  options: CacheOptions,
  file: ReadFile,
  contextPaths: string[],
  requested: Fingerprints,
  signal: AbortSignal,
  checkpoint: () => Promise<void>,
) {
  const result = await analyseSelectedFiles({
    rootDir: options.rootDir,
    paths: [file.path],
    contextPaths,
    settings: options.settings,
    signal,
    checkpoint,
  });
  signal.throwIfAborted();
  const contextLimited =
    !result.complete &&
    result.failures.length > 0 &&
    result.failures.every((failure) => failure.includes('context-limited:'));
  if ((!result.complete && !contextLimited) || !result.pages[file.path]) {
    throw new Error(`Анализ ${file.path} не завершён: ${result.failures.join('; ')}`);
  }
  if (!includesHashes(result.fingerprints, { ...requested, [file.path]: file.fingerprint })) {
    throw changed(file.path);
  }
  if (contextLimited)
    return {
      ...file,
      page: sourcePage(file),
      level: 'source' as const,
      dependencies: {},
      limitation: `Разбор ${file.path} ограничен окном модели. Доступен исходник; проверяй нужные диапазоны через inspect или выбери меньший контекст.`,
    };
  return {
    ...file,
    page: result.pages[file.path]!,
    level: 'analysis' as const,
    dependencies: Object.fromEntries(
      Object.entries(result.fingerprints).filter(([path]) => path !== file.path),
    ),
  };
}
