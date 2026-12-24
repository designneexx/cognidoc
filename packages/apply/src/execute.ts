import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { dirname, join } from 'pathe';
import { applyToText } from './patch';
import { assertNoLinks, assertSafePackageName, resolveInside } from './safety';
import type { Instructions, Operation } from './schema';
import { assertPlanTarget } from './target';

/**
 * Применение инструкций.
 *
 * Две вещи обязательны и не настраиваются. Первая — резервная копия: перед
 * первой перезаписью или удалением прежнее содержимое уходит в .cognidoc/backups,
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
  /** Перед записью проверяет, разрешает ли редактор менять файл на диске. */
  assertEditable?: (absolutePath: string) => void;
  signal?: AbortSignal;
};

export type OperationReport = { op: string; target: string; status: string };

export type ExecuteReport = {
  applied: OperationReport[];
  failed: OperationReport[];
  backupDir?: string;
  /** Снимок диска для последующего подтверждения пробного запуска. */
  baseFiles?: Instructions['baseFiles'];
};

function describe(operation: Operation): string {
  return operation.op === 'install' ? operation.packages.join(', ') : operation.path;
}
type FileState = { path: string; hash: string | null; current: Buffer | null };
type Files = Map<string, FileState>;

function digest(content: Buffer | null): string | null {
  return content === null ? null : createHash('sha256').update(content).digest('hex');
}

async function readCurrent(options: ExecuteOptions, file: string): Promise<Buffer | null> {
  await assertNoLinks(options.projectDir, file);
  try {
    return await readFile(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function guard(options: ExecuteOptions, file: string): void {
  options.signal?.throwIfAborted();
  options.assertEditable?.(file);
}

async function snapshot(
  path: string,
  options: ExecuteOptions,
  files: Files,
  expected: Instructions['baseFiles'],
  optional = false,
) {
  const file = resolveInside(options.projectDir, path);
  let state = files.get(file);
  if (!state) {
    const current = await readCurrent(options, file);
    state = { path, hash: digest(current), current };
    files.set(file, state);
  }
  if (expected) {
    const base = expected.filter((item) => item.path === path);
    if ((!optional || base.length) && (base.length !== 1 || base[0]?.sha256 !== state.hash)) {
      throw new Error(`конфликт с исходной версией ${path}, обновите план`);
    }
  }
  guard(options, file);
  return { file, state };
}

async function applyFile(
  operation: Exclude<Operation, { op: 'install' }>,
  options: ExecuteOptions,
  files: Files,
  expected: Instructions['baseFiles'],
  backupDir: string,
  saved: Set<string>,
): Promise<string> {
  const { file, state } = await snapshot(operation.path, options, files, expected);

  // Патч после write или другого патча видит тот же результат в preview и на диске.
  const before = state.current;
  let next: Buffer | null = null;
  if (operation.op === 'delete') {
    if (before === null) return 'уже отсутствует';
  } else {
    if (operation.op === 'patch' && before === null) {
      throw new Error('файла нет — правка участком требует существующего файла');
    }
    const outcome = applyToText(operation, before?.toString('utf8') ?? '');
    if (!outcome.ok) throw new Error(outcome.reason);
    next = Buffer.from(outcome.text);
    if (before?.equals(next)) return 'без изменений';
  }

  if (!options.dryRun) {
    if (before === null) await mkdir(dirname(file), { recursive: true });
    if (state.hash !== null && !saved.has(file) && before !== null) {
      const copy = join(backupDir, state.path);
      await assertNoLinks(options.projectDir, copy);
      await mkdir(dirname(copy), { recursive: true });
      await writeFile(copy, before, { flag: 'wx' });
      saved.add(file);
    }
    // Включает время модального подтверждения и ожидание предыдущих операций.
    const actual = await readCurrent(options, file);
    guard(options, file);
    if (digest(before) !== digest(actual)) throw new Error('файл изменился во время применения');
    if (next === null) await unlink(file);
    else await writeFile(file, next, { flag: before === null ? 'wx' : 'w' });
  }
  state.current = next;
  if (next === null) return options.dryRun ? 'удалил бы' : 'удалён';
  if (before === null) return options.dryRun ? 'создал бы' : 'создан';
  if (operation.op === 'patch') return options.dryRun ? 'заменил бы участок' : 'участок заменён';
  return options.dryRun ? 'перезаписал бы' : 'перезаписан';
}

async function applyInstall(
  operation: Extract<Operation, { op: 'install' }>,
  options: ExecuteOptions,
  files: Files,
  expected: Instructions['baseFiles'],
): Promise<string> {
  operation.packages.forEach(assertSafePackageName);
  if (!options.allowInstall) {
    throw new Error('установка пакетов запрещена: запустите с --allow-install');
  }
  // Планировщик не читает все служебные файлы npm. Снимок дополняется при просмотре.
  const manifests = ['package.json', 'package-lock.json', 'npm-shrinkwrap.json'];
  for (const name of manifests) {
    const { file, state } = await snapshot(name, options, files, expected, true);
    if (!options.dryRun && digest(await readCurrent(options, file)) !== digest(state.current)) {
      throw new Error(`файл ${name} изменился во время применения`);
    }
  }
  if (options.dryRun) return 'установил бы';
  for (const name of manifests) guard(options, resolveInside(options.projectDir, name));

  const args = ['install', ...(operation.dev ? ['--save-dev'] : []), ...operation.packages];
  const settings = { cwd: options.projectDir, signal: options.signal };
  if (process.platform === 'win32') {
    // npm.cmd требует cmd.exe. В аргументах допустимы лишь проверенные npm-спецификаторы.
    await run(
      'cmd.exe',
      ['/d', '/s', '/c', 'npm.cmd', ...args.map((arg) => arg.replaceAll('^', '^^'))],
      settings,
    );
  } else {
    await run('npm', args, settings);
  }
  for (const name of manifests) {
    const file = resolveInside(options.projectDir, name);
    const state = files.get(file);
    if (state) state.current = await readCurrent(options, file);
  }
  return 'установлены';
}

export async function execute(
  instructions: Instructions,
  options: ExecuteOptions,
): Promise<ExecuteReport> {
  if (instructions.target !== undefined) {
    try {
      await assertPlanTarget(options.projectDir, instructions.target);
    } catch (error) {
      const status = error instanceof Error ? error.message : String(error);
      return { applied: [], failed: [{ op: 'target', target: options.projectDir, status }] };
    }
  }
  // Конфликт любого файла в плане со снимком должен прервать всё до первой записи.
  if (instructions.baseFiles && !options.dryRun) {
    const preview = await execute(instructions, { ...options, dryRun: true });
    if (preview.failed.length) return { applied: [], failed: preview.failed };
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-') + '-' + randomUUID();
  const backupDir = join(options.projectDir, '.cognidoc', 'backups', stamp);
  const saved = new Set<string>();
  const files: Files = new Map();
  const applied: OperationReport[] = [];
  const failed: OperationReport[] = [];

  for (const operation of instructions.operations) {
    const target = describe(operation);
    try {
      options.signal?.throwIfAborted();
      const status =
        operation.op === 'install'
          ? await applyInstall(operation, options, files, instructions.baseFiles)
          : await applyFile(operation, options, files, instructions.baseFiles, backupDir, saved);
      applied.push({ op: operation.op, target, status });
    } catch (error) {
      const reason = options.signal?.aborted
        ? 'отменено пользователем'
        : error instanceof Error
          ? error.message
          : String(error);
      failed.push({ op: operation.op, target, status: reason });
      if (options.signal?.aborted || (instructions.baseFiles && !options.dryRun)) break;
    }
  }
  return {
    applied,
    failed,
    ...(saved.size ? { backupDir } : {}),
    ...(options.dryRun
      ? { baseFiles: Array.from(files.values(), ({ path, hash }) => ({ path, sha256: hash })) }
      : {}),
  };
}
