import { estimateCodeLines } from '@cognidoc/contracts';
import type { RawDocumentation } from '../corpus/types';
import type { createFileResearch, ResearchFile } from './cache';
import { describeResearchFile } from './descriptions';
import { readResearchFile, SnapshotChangedError, sourcePage, type ReadFile } from './files';
import type { Exploration, ExploreOptions, ExploreRequest } from './types';

/** Статус относительно публикации. Изменения внутри одного запроса учитываются отдельно. */
export type SourceCheck = {
  path: string;
  galaxyName?: string;
  createdAt?: string;
  modifiedAt?: string;
  readAt?: string;
  publishedAt?: string;
  status: 'current' | 'stale' | 'new' | 'unknown' | 'unavailable';
  changedDuring?: boolean;
  reread?: boolean;
};

export function sourceCheck(
  path: string,
  file: ReadFile | undefined,
  doc?: RawDocumentation,
  startedAt?: number,
): SourceCheck {
  const published = Date.parse(doc?.generatedAt ?? '');
  const dates = Number.isFinite(published)
    ? { publishedAt: new Date(published).toISOString() }
    : {};
  if (!file) return { path, ...dates, status: 'unavailable' };
  const hash = doc?.generation?.fileFingerprints?.[path];
  let status: SourceCheck['status'] = 'unknown';
  // Касание файла не меняет код. Обратное тоже возможно при восстановлении mtime.
  if (typeof hash === 'string' && hash) status = file.fingerprint === hash ? 'current' : 'stale';
  else if (doc && !Object.hasOwn(doc.pages, path)) status = 'new';
  else if (Date.parse(file.modifiedAt ?? '') > published) status = 'stale';
  const changedDuring =
    file.changedDuring ||
    (startedAt !== undefined &&
      [file.createdAt, file.modifiedAt].some((iso) => {
        const date = Date.parse(iso ?? '');
        return date > startedAt && date <= Date.parse(file.readAt ?? '');
      }));
  return {
    path,
    ...dates,
    ...(file.createdAt && { createdAt: file.createdAt }),
    ...(file.modifiedAt && { modifiedAt: file.modifiedAt }),
    ...(file.readAt && { readAt: file.readAt }),
    status,
    ...(changedDuring && { changedDuring: true }),
    ...((status === 'stale' || changedDuring) && { reread: true }),
  };
}

export function datesChanged(before: SourceCheck | ReadFile, after: ReadFile): boolean {
  return before.modifiedAt !== after.modifiedAt || before.createdAt !== after.createdAt;
}

function rawSource(file: ReadFile): ResearchFile {
  return {
    ...file,
    codeLines: estimateCodeLines(file.text, file.path),
    page: sourcePage(file),
    level: 'source',
    reused: false,
    dependencies: {},
  };
}

/** Факты и диапазоны относятся к прежнему снимку. Не переносим их в новый ответ. */
function discardNotes(state: Exploration, changed: Set<string>): void {
  state.findings = state.findings.filter((item) =>
    item.sources.every((path) => !changed.has(path)),
  );
  for (const [key, excerpt] of state.excerpts)
    if (changed.has(excerpt.path)) state.excerpts.delete(key);
  // У описаний модели нет списка использованных источников.
  state.fileDescriptions?.clear();
  state.enough = false;
}

/** Проверяем также зависимости готовых документов, даже если они прочитаны только в прошлом чате. */
export async function verifySources(
  state: Exploration,
  options: ExploreOptions,
  request: ExploreRequest,
  read: ReturnType<typeof createFileResearch>,
  maxFiles: number,
  startedAt: number,
) {
  const { control } = request;
  const changed = (state.changedDuring ??= new Set());
  const missing = (state.unavailable ??= new Set());
  const targets = new Set(state.files.keys());
  for (const path of missing) {
    if (targets.size >= maxFiles) break;
    targets.add(path);
  }
  const paths = new Set(targets);
  for (const file of state.files.values())
    for (const path of Object.keys(file.dependencies)) paths.add(path);

  const snapshot = async (path: string, retryMissing: boolean): Promise<ReadFile | undefined> => {
    await control.checkpoint();
    try {
      // Вновь появившийся путь должен пройти те же проверки ядра, что и при первом чтении.
      return retryMissing
        ? await read(path, false, [], control)
        : await readResearchFile(options.rootDir, path, control.signal);
    } catch (error) {
      control.signal.throwIfAborted();
      if (error instanceof SnapshotChangedError) changed.add(path);
      return undefined;
    }
  };
  const verified = new Map<string, ReadFile | undefined>();
  for (const path of paths) {
    const file = await snapshot(path, missing.has(path));
    verified.set(path, file);
    if (
      file?.changedDuring ||
      (targets.has(path) && file?.fingerprint !== state.files.get(path)?.fingerprint)
    )
      changed.add(path);
  }
  await control.checkpoint();
  const invalid = new Set(changed);
  for (const [path, file] of state.files) {
    for (const [dependency, hash] of Object.entries(file.dependencies)) {
      if (verified.get(dependency)?.fingerprint === hash) continue;
      invalid.add(path);
      invalid.add(dependency);
      changed.add(dependency);
    }
  }
  for (const path of targets) {
    if (!invalid.has(path)) continue;
    const file = verified.get(path);
    if (file) {
      missing.delete(path);
      const updated = rawSource(file);
      state.files.set(path, updated);
      request.emit(describeResearchFile(updated, state.rounds));
    } else {
      state.files.delete(path);
      missing.add(path);
    }
  }
  if (invalid.size) {
    discardNotes(state, invalid);
    const note = `Во время исследования изменились источники: ${[...changed].join(', ')}. Прежние выводы по ним исключены.`;
    state.errors.push(note);
    request.emit({ type: 'stage', stage: 'gate', note });
  }
  const describe = (path: string, file?: ReadFile): SourceCheck => {
    const first = state.files.get(path);
    return {
      ...sourceCheck(path, file, options.initial, startedAt),
      ...((changed.has(path) || (file && first && datesChanged(first, file))) && {
        changedDuring: true,
        ...(file && { reread: true }),
      }),
    };
  };
  const sourceChecks = [...verified].map(([path, file]) => describe(path, file));
  // Нужны только отпечатки. Не удерживаем вторую копию исходников на всё время ответа.
  const expected = new Map([...verified].map(([path, file]) => [path, file?.fingerprint]));
  let conflictingSnapshots = false;
  return {
    sourceChecks,
    // Критик может выбрать новый файл после первой сверки. Сохраняем именно
    // его отпечаток при чтении, включая скрытые зависимости готового разбора.
    include(file: ResearchFile) {
      targets.add(file.path);
      for (const [path, hash] of [
        [file.path, file.fingerprint] as const,
        ...Object.entries(file.dependencies),
      ]) {
        if (expected.has(path)) {
          if (expected.get(path) !== hash) {
            conflictingSnapshots = true;
            changed.add(path);
          }
          continue;
        }
        expected.set(path, hash);
        sourceChecks.push(path === file.path ? describe(path, file) : { path, status: 'unknown' });
      }
    },
    async recheck(): Promise<boolean> {
      let drift = conflictingSnapshots;
      for (const [index, check] of sourceChecks.entries()) {
        const path = check.path;
        const file = await snapshot(path, targets.has(path) && !expected.get(path));
        // Перенос, касание или повторное сохранение идентичного содержимого
        // отражаем в датах, не заставляя модель переписывать верный ответ.
        if (file?.fingerprint === expected.get(path)) {
          if (file && !check.readAt) sourceChecks[index] = describe(path, file);
          else if (file && (file.changedDuring || datesChanged(check, file)))
            sourceChecks[index] = { ...describe(path, file), changedDuring: true, reread: true };
          continue;
        }
        drift = true;
        changed.add(path);
        sourceChecks[index] = describe(path, file);
      }
      await control.checkpoint();
      return drift;
    },
  };
}
