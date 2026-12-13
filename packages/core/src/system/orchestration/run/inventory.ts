import {
  classifierSpec,
  type ClassifierInput,
  type ClassifierOutput,
} from '../../../authors/classifier';
import { consult } from '../../../authors/types';
import type { FileNode } from '../../../types';
import type { SyncFileReader } from '../../being/fileStore';
import { info, step } from '../../io/logger';
import { canAfford } from '../convergence';
import { saveSnapshot, type RunContext } from './context';

/** Сколько неочевидных файлов отдавать Классификатору за прогон. */
const CLASSIFIER_LIMIT = 100;
/** Сколько первых строк файла показывать Классификатору. */
const PREVIEW_LINES = 20;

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

  step(`Классификация: ${unclassified.length} неочевидных файлов`);
  const result = await consult(author, classifierSpec, {
    files: unclassified.slice(0, CLASSIFIER_LIMIT).map((file) => classifierEntry(file, store)),
    tree: being.tree,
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
