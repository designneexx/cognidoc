import {
  classifierSpec,
  type ClassifierInput,
  type ClassifierOutput,
} from '../../../authors/classifier';
import { consult } from '../../../authors/types';
import { inputTokensForAdaptation } from '../../../llm/contextWindow';
import type { FileNode } from '../../../types';
import type { SyncFileReader } from '../../being/fileStore';
import { info, step } from '../../io/logger';
import { canAfford } from '../convergence';
import { saveSnapshot, type RunContext } from './context';

/** Сколько неочевидных файлов отдавать Классификатору за прогон. */
const CLASSIFIER_LIMIT = 100;
/** Сколько первых строк файла показывать Классификатору. */
const PREVIEW_LINES = 20;

/** Для общего обзора fast достаточно корня и примеров из разных ветвей.
 * Сам граф по-прежнему строится по всем файлам. */
export function overviewTree({ config, being }: RunContext): string {
  if (!config.structuralOnly) return being.tree;
  const available = inputTokensForAdaptation(config, { model: config.models.heavy });
  const limit = Math.min(12_000, Math.floor(available / 2));
  if (being.tree.length <= limit) return being.tree;
  const roots: string[] = [];
  const branches: string[] = [];
  for (const { relPath } of being.files) (relPath.includes('/') ? branches : roots).push(relPath);
  const lines = [
    `Выборка путей из ${being.files.length} файлов. Отсутствие пути в выборке ничего не доказывает.`,
  ];
  let remaining = limit - lines[0].length;
  const sample = (paths: string[], budget: number) => {
    const chars = paths.reduce((total, path) => total + path.length + 1, 0);
    const stride = Math.max(1, Math.ceil(chars / Math.max(1, budget)));
    for (let i = 0; i < paths.length; i += stride) {
      const cost = paths[i].length + 1;
      if (cost > budget) continue;
      lines.push(paths[i]);
      remaining -= cost;
      budget -= cost;
    }
  };
  sample(roots, branches.length ? remaining / 3 : remaining);
  sample(branches, remaining);
  return lines.join('\n');
}

/**
 * Фаза 0, продолжение: классификация, инвентаризация и её снимок.
 *
 * Пустой проект обнаруживается только после записи инвентаризации:
 * сведения о сканировании нужны именно тогда, когда разбирать нечего.
 */
export async function takeInventory(run: RunContext): Promise<void> {
  const { being } = run;
  info(`${being.files.length} файлов, пропущено ${being.skipped.length}`);

  await classifyUnclassified(run);

  const byCategory = countCategories(being.files);
  info(`Классификация: ${describeCategories(byCategory)}`);
  writeInventory(run, byCategory);
  await saveInventorySnapshot(run, byCategory);

  if (being.files.length === 0) {
    throw new Error(`В ${being.rootDir} нечего разбирать: не найдено ни одного файла.`);
  }
}

/** Классификатор зовётся только для того, что не решилось правилами по пути. */
async function classifyUnclassified(run: RunContext): Promise<void> {
  const { being, config, budget, author, store } = run;
  const unclassified = being.files.filter((file) => !file.classification);
  if (unclassified.length === 0 || config.dryRun) return;
  if (!canAfford(budget, 1)) {
    run.failures.push('classifier: недостаточно бюджета');
    return;
  }

  const limit = config.structuralOnly
    ? Math.min(
        24,
        Math.max(
          1,
          Math.floor(inputTokensForAdaptation(config, { model: config.models.heavy }) / 800),
        ),
      )
    : CLASSIFIER_LIMIT;
  const files = unclassified.slice(0, limit).map((file) => classifierEntry(file, store));
  if (config.structuralOnly) {
    for (const file of files) file.preview = file.preview?.slice(0, 320);
  }
  step(`Классификация: ${files.length} из ${unclassified.length} неочевидных файлов`);
  const result = await consult(author, classifierSpec, {
    files,
    tree: overviewTree(run),
  });

  applyClassifications(being.files, result.classifications);
}

function classifierEntry(file: FileNode, store: SyncFileReader): ClassifierInput['files'][number] {
  const loaded = store.load(file);
  const preview =
    loaded && !loaded.truncated
      ? loaded.content.split('\n').slice(0, PREVIEW_LINES).join('\n')
      : undefined;

  return {
    relPath: file.relPath,
    name: file.name,
    ext: file.ext,
    sizeBytes: file.sizeBytes,
    preview,
  };
}

/** Гипотеза модели помечается как `inferred`: её можно отличить от правила. */
function applyClassifications(files: FileNode[], items: ClassifierOutput['classifications']): void {
  for (const item of items) {
    const file = files.find((candidate) => candidate.relPath === item.relPath);
    if (!file) continue;

    file.classification = {
      category: item.category,
      source: 'inferred',
      confidence: item.confidence,
      reason: item.reason,
    };
  }
}

function countCategories(files: FileNode[]): Map<string, number> {
  return files.reduce((counts, file) => {
    const category = file.classification?.category ?? 'unclassified';
    return counts.set(category, (counts.get(category) ?? 0) + 1);
  }, new Map<string, number>());
}

function describeCategories(byCategory: Map<string, number>): string {
  return [...byCategory.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([category, count]) => `${category}: ${count}`)
    .join(', ');
}

function writeInventory(run: RunContext, byCategory: Map<string, number>): void {
  const { being } = run;

  run.artifacts.write('00-being', {
    rootDir: being.rootDir,
    files: being.files.map((file) => ({
      relPath: file.relPath,
      sizeBytes: file.sizeBytes,
      lastModified: file.lastModified,
      classification: file.classification,
    })),
    skipped: being.skipped,
    categoryStats: Object.fromEntries(byCategory),
  });
}

async function saveInventorySnapshot(
  run: RunContext,
  byCategory: Map<string, number>,
): Promise<void> {
  const { being } = run;
  const values = being.files.map(
    (file) => `${file.relPath}:${file.lastModified ?? 'unknown'}:${file.sizeBytes}`,
  );

  await saveSnapshot(
    run,
    'inventory',
    { values, rules: 'classifier.v1' },
    { files: being.files, skipped: being.skipped, categoryStats: Object.fromEntries(byCategory) },
  );
}
