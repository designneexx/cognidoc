import { execFile } from 'node:child_process';
import { isAbsolute, resolve } from 'node:path';
import { promisify } from 'node:util';

export type GitWarning = {
  level: 'warning' | 'danger' | 'unknown';
  title: string;
  advice: string;
  files: string[];
};

function key(path: string) {
  return process.platform === 'win32' ? path.toLowerCase() : path;
}

// porcelain v1 -z всегда возвращает пути от корня Git. У переноса и копирования
// второе нуль-терминированное поле содержит исходное имя, включая пробелы.
export function classifyChanges(
  repo: string,
  root: string,
  targets: string[],
  status: string,
): GitWarning | undefined {
  const planned = new Map(targets.map((file) => [key(resolve(root, file)), file]));
  const changed = new Set<string>();
  const overlap = new Set<string>();
  const fields = status.split('\0');
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i]!;
    if (!field) continue;
    const names = [field.slice(3)];
    if (/[RC]/.test(field.slice(0, 2))) names.push(fields[++i] ?? '');
    for (const name of names) {
      if (!name) continue;
      changed.add(name);
      const target = planned.get(key(resolve(repo, name)));
      if (target) overlap.add(target);
    }
  }
  if (!changed.size) return;
  const danger = overlap.size > 0;
  return {
    level: danger ? 'danger' : 'warning',
    title: danger
      ? 'План затронет файлы с незакоммиченными изменениями'
      : 'В Git есть незакоммиченные изменения в других файлах',
    advice: danger
      ? 'Правки могут смешаться с вашей работой. Сначала сделайте коммит, затем примените план.'
      : 'Совпадений с файлами плана нет. Рекомендуем сначала сделать коммит, чтобы изменения было проще проверить и отменить.',
    files: [...(danger ? overlap : changed)].sort(),
  };
}

export function describeGit(warning: GitWarning) {
  const paths = warning.files.slice(0, 8);
  if (warning.files.length > paths.length)
    paths.push('Ещё файлов · ' + (warning.files.length - paths.length));
  return [warning.advice, ...paths].join('\n');
}

export async function reviewGit(root: string, targets: string[]): Promise<GitWarning | undefined> {
  const git = async (args: string[]) => {
    const { stdout } = await promisify(execFile)(
      'git',
      ['--no-optional-locks', '-c', 'core.fsmonitor=false', ...args],
      {
        cwd: root,
        windowsHide: true,
        timeout: 10000,
        maxBuffer: 8 * 1024 * 1024,
        env: { ...process.env, LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0' },
        encoding: 'utf8',
      },
    );
    return stdout;
  };
  try {
    const repo = (await git(['rev-parse', '--show-toplevel'])).replace(/\r?\n$/, '');
    if (!isAbsolute(repo)) throw new Error('Нет пути Git');
    const status = await git(['status', '--porcelain=v1', '-z', '--untracked-files=all']);
    return classifyChanges(repo, root, targets, status);
  } catch (error) {
    if ((error as { stderr?: string }).stderr?.includes('not a git repository')) return;
    return {
      level: 'unknown',
      title: 'Не удалось проверить состояние Git',
      advice: 'Проверьте изменения вручную и сделайте коммит перед применением плана.',
      files: [],
    };
  }
}
