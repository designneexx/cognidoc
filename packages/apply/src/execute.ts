import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { dirname, join } from 'pathe';
import { applyPatch } from './patch';
import { assertSafePackageName, resolveInside } from './safety';
import type { Instructions, Operation } from './schema';

/**
 * Применение инструкций.
 *
 * Две вещи обязательны и не настраиваются. Первая — резервная копия: перед
 * каждой перезаписью и удалением прежнее содержимое уходит в .cognidoc/backups,
 * потому что инструкцию писала модель, и «откатить» должно быть возможно без
 * системы контроля версий. Вторая — проверка пути на каждой операции, а не
 * один раз на входе: набор применяется по одной, и отказ на третьей не должен
 * означать, что первые две ушли куда попало.
 */

const run = promisify(execFile);

export type ExecuteOptions = {
  projectDir: string;
  /** Ничего не менять, только показать, что было бы сделано. */
  dryRun: boolean;
  /** Установка пакетов требует отдельного разрешения: это выход в сеть. */
  allowInstall: boolean;
};

export type OperationReport = { op: string; target: string; status: string };

export type ExecuteReport = {
  applied: OperationReport[];
  failed: OperationReport[];
  backupDir?: string;
};

function describe(operation: Operation): string {
  return operation.op === 'install' ? operation.packages.join(', ') : operation.path;
}
/** Копия прежнего содержимого рядом с прогоном: откат без git. */
async function backup(absPath: string, relPath: string, backupDir: string): Promise<void> {
  if (!existsSync(absPath)) return;

  const target = join(backupDir, relPath);
  await mkdir(dirname(target), { recursive: true });
  await copyFile(absPath, target);
}

async function applyWrite(
  operation: Extract<Operation, { op: 'write' }>,
  options: ExecuteOptions,
  backupDir: string,
): Promise<string> {
  return applyText(operation.path, operation, operation.content, options, backupDir);
}

/**
 * Замена участка в существующем файле.
 *
 * Файла нет — это отказ, а не создание: правка ссылается на текст, которого
 * не существует, и записать вместо него один новый фрагмент значит потерять
 * всё, ради чего файл создавался. Пусть модель пришлёт `write`.
 */
async function applyPatchOperation(
  operation: Extract<Operation, { op: 'patch' }>,
  options: ExecuteOptions,
  backupDir: string,
): Promise<string> {
  const absPath = resolveInside(options.projectDir, operation.path);

  if (!existsSync(absPath)) {
    throw new Error('файла нет — правка участком требует существующего файла');
  }

  const before = await readFile(absPath, 'utf8');
  const outcome = applyPatch(before, operation.find, operation.replace);

  if (!outcome.ok) throw new Error(outcome.reason);

  return applyText(operation.path, operation, outcome.text, options, backupDir, before);
}

/** Запись готового текста: общая часть полной записи и замены участка. */
async function applyText(
  path: string,
  operation: Operation,
  next: string,
  options: ExecuteOptions,
  backupDir: string,
  known?: string,
): Promise<string> {
  const absPath = resolveInside(options.projectDir, path);
  const existed = existsSync(absPath);

  if (existed) {
    const current = known ?? (await readFile(absPath, 'utf8'));
    if (current === next) return 'без изменений';
  }

  if (options.dryRun) {
    if (!existed) return 'создал бы';
    return operation.op === 'patch' ? 'заменил бы участок' : 'перезаписал бы';
  }

  await backup(absPath, path, backupDir);

  /**
   * Каталог нужен только новому файлу: у существующего он уже есть, и создавать
   * его повторно бессмысленно. Проверка пути (`resolveInside`) к этому моменту
   * выполнена, поэтому `mkdir` не может выйти за пределы проекта.
   */
  if (!existed) await mkdir(dirname(absPath), { recursive: true });
  await writeFile(absPath, next, 'utf8');

  if (!existed) return 'создан';

  return operation.op === 'patch' ? 'участок заменён' : 'перезаписан';
}

async function applyDelete(
  operation: Extract<Operation, { op: 'delete' }>,
  options: ExecuteOptions,
  backupDir: string,
): Promise<string> {
  const absPath = resolveInside(options.projectDir, operation.path);
  if (!existsSync(absPath)) return 'уже отсутствует';
  if (options.dryRun) return 'удалил бы';

  await backup(absPath, operation.path, backupDir);
  await rm(absPath, { recursive: true, force: true });

  return 'удалён';
}

async function applyInstall(
  operation: Extract<Operation, { op: 'install' }>,
  options: ExecuteOptions,
): Promise<string> {
  operation.packages.forEach(assertSafePackageName);

  if (!options.allowInstall) {
    throw new Error('установка пакетов запрещена: запустите с --allow-install');
  }
  if (options.dryRun) return 'установил бы';

  const args = ['install', ...(operation.dev ? ['--save-dev'] : []), ...operation.packages];
  await run('npm', args, { cwd: options.projectDir, shell: true });

  return 'установлены';
}

function applyOne(
  operation: Operation,
  options: ExecuteOptions,
  backupDir: string,
): Promise<string> {
  if (operation.op === 'write') return applyWrite(operation, options, backupDir);
  if (operation.op === 'patch') return applyPatchOperation(operation, options, backupDir);
  if (operation.op === 'delete') return applyDelete(operation, options, backupDir);

  return applyInstall(operation, options);
}

export async function execute(
  instructions: Instructions,
  options: ExecuteOptions,
): Promise<ExecuteReport> {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupDir = join(options.projectDir, '.cognidoc', 'backups', stamp);

  const applied: OperationReport[] = [];
  const failed: OperationReport[] = [];

  for (const operation of instructions.operations) {
    const target = describe(operation);

    try {
      const status = await applyOne(operation, options, backupDir);
      applied.push({ op: operation.op, target, status });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      failed.push({ op: operation.op, target, status: reason });
    }
  }

  return {
    applied,
    failed,
    ...(options.dryRun || !existsSync(backupDir) ? {} : { backupDir }),
  };
}
