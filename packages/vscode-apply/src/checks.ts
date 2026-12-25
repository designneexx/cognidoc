import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import type { Publication } from './ragClient';

export type Check = {
  label: string;
  command: string;
  args: string[];
  detail?: string;
  launch?: boolean;
};
export type CheckResult = { label: string; code: number | null; stopped: boolean; log: string };

function findNode() {
  const exe = process.platform === 'win32' ? 'node.exe' : 'node';
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    const path = join(dir, exe);
    if (isAbsolute(path) && existsSync(path)) return path;
  }
  return exe;
}

function npmScript(root: string, name: string, scripts: Record<string, unknown>): Check {
  const node = findNode();
  const npm = join(dirname(node), 'node_modules/npm/bin/npm-cli.js');
  const win = process.platform === 'win32';
  const detail = ['pre' + name, name, 'post' + name]
    .filter((key) => typeof scripts[key] === 'string')
    .map((key) => key + ' → ' + scripts[key])
    .join('\n');
  const args = ['run', name];
  if ((name === 'test' || name === 'vitest') && scripts[name] === 'vitest') args.push('--', 'run');
  // На Windows вызываем npm через node без промежуточной оболочки.
  if (win && !existsSync(npm))
    throw new Error(
      'Не найден npm-cli.js рядом с Node.js. Настройте cognidocApply.checks для ' + root,
    );
  return {
    label: 'npm run ' + name,
    command: win ? node : 'npm',
    args: win ? [npm, ...args] : args,
    detail,
    launch: name === 'start' || name === 'dev',
  };
}

export function checksFor(root: string, extra: unknown): Check[] {
  const items: Check[] = [];
  const manifest = join(root, 'package.json');
  const scripts = existsSync(manifest)
    ? (JSON.parse(readFileSync(manifest, 'utf8')).scripts ?? {})
    : {};
  for (const name of [
    'typecheck',
    'type-check',
    'tsc',
    'test',
    'vitest',
    'build',
    'start',
    'dev',
  ]) {
    if (typeof scripts[name] === 'string') items.push(npmScript(root, name, scripts));
  }
  const vitest = join(root, 'node_modules/vitest/vitest.mjs');
  if (!scripts.test && !scripts.vitest && existsSync(vitest))
    items.push({ label: 'Тесты · vitest run', command: findNode(), args: [vitest, 'run'] });
  const tsc = join(root, 'node_modules/typescript/bin/tsc');
  if (
    !['typecheck', 'type-check', 'tsc'].some((name) => scripts[name]) &&
    existsSync(tsc) &&
    existsSync(join(root, 'tsconfig.json'))
  )
    items.unshift({ label: 'Типы · tsc --noEmit', command: findNode(), args: [tsc, '--noEmit'] });
  if (Array.isArray(extra))
    for (const item of extra) {
      if (
        typeof item?.label !== 'string' ||
        typeof item.command !== 'string' ||
        !item.command.trim() ||
        !Array.isArray(item.args) ||
        !item.args.every((s: unknown) => typeof s === 'string')
      )
        throw new Error('Проверьте формат cognidocApply.checks.');
      items.push({ label: item.label, command: item.command, args: item.args });
    }
  return items;
}

export function generator(root: string, override: string, publication: Publication): Check {
  const cli = join(root, 'node_modules/@cognidoc/cli/dist/index.js');
  const path =
    override || (existsSync(cli) ? cli : join(root, 'node_modules/cognidoc/bin/gen.cjs'));
  if (!isAbsolute(path) || !existsSync(path))
    throw new Error(
      'Укажите в cognidocApply.generatorPath абсолютный путь к cognidoc/bin/gen.cjs или @cognidoc/cli/dist/index.js.',
    );
  return {
    label: 'Обновление документации',
    command: findNode(),
    args: [
      path,
      'generate',
      '--dir',
      '.',
      '--mode',
      publication.mode,
      ...(publication.graph ? ['--node-graph'] : []),
    ],
  };
}

export function commandText(item: Check): string {
  return (
    [item.command, ...item.args].map((arg) => JSON.stringify(arg)).join(' ') +
    (item.detail ? '\n' + item.detail : '')
  );
}

export function diagnostic(text: string): string {
  return stripVTControlCharacters(text)
    .replace(/(https?:\/\/)[^/\s@]+@/gi, '$1***@')
    .replace(
      /\b((?:[\w-]*?(?:token|secret|password|api[_-]?key)|authorization)\s*[:=]\s*)(?:bearer\s+)?[^\s,;]+/gi,
      '$1***',
    )
    .slice(-6000);
}

export async function runCheck(
  root: string,
  item: Check,
  signal: AbortSignal,
  output: (s: string) => void,
): Promise<CheckResult> {
  signal.throwIfAborted();
  const win = process.platform === 'win32';
  const child = spawn(item.command, item.args, {
    cwd: root,
    shell: false,
    windowsHide: true,
    detached: !win,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let tail = '';
  const receive = (chunk: string) => {
    tail = (tail + chunk).slice(-14000);
    output(chunk);
  };
  child.stdout.setEncoding('utf8').on('data', receive);
  child.stderr.setEncoding('utf8').on('data', receive);
  let timer: NodeJS.Timeout | undefined;
  const stop = () => {
    if (!child.pid) return;
    if (win) {
      const killer = spawn(
        join(process.env.SystemRoot || 'C:\\Windows', 'System32/taskkill.exe'),
        ['/pid', String(child.pid), '/T', '/F'],
        { windowsHide: true, stdio: 'ignore' },
      );
      killer.on('error', () => child.kill());
      killer.on('close', (code) => {
        if (code) child.kill();
      });
    } else {
      const kill = (sig: NodeJS.Signals) => {
        try {
          process.kill(-child.pid!, sig);
        } catch {
          /* уже завершён */
        }
      };
      kill('SIGTERM');
      timer = setTimeout(() => kill('SIGKILL'), 1500);
    }
  };
  signal.addEventListener('abort', stop, { once: true });
  try {
    return await new Promise<CheckResult>((resolve) => {
      child.on('error', (e) => receive('\n' + e.message));
      child.once('close', (code) =>
        resolve({ label: item.label, code, stopped: signal.aborted, log: diagnostic(tail) }),
      );
    });
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', stop);
  }
}

export function checkSummary(results: CheckResult[]): string {
  return results
    .map(
      (item) =>
        item.label +
        ' · ' +
        (item.stopped
          ? 'остановлено'
          : item.code === 0
            ? 'успешно'
            : 'ошибка (' + (item.code ?? 'завершено сигналом') + ')') +
        (!item.stopped && item.code !== 0
          ? '\n' + item.log.slice(-Math.floor(6000 / results.length))
          : ''),
    )
    .join('\n\n');
}
