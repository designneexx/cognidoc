import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';

const markers: Record<string, string> = {
  'package.json': 'JS/TS',
  'pom.xml': 'Java',
  'build.gradle': 'Gradle',
  'build.gradle.kts': 'Gradle',
  'pyproject.toml': 'Python',
  'requirements.txt': 'Python',
  'setup.py': 'Python',
  'go.mod': 'Go',
  'Cargo.toml': 'Rust',
  'composer.json': 'PHP',
  Gemfile: 'Ruby',
  'Package.swift': 'Swift',
  'CMakeLists.txt': 'C++',
  '.git': 'Git',
};
const skipped = new Set([
  'node_modules',
  'vendor',
  'dist',
  'build',
  'target',
  'out',
  'bin',
  'obj',
  'coverage',
  'venv',
  '__pycache__',
  'philosophy-represenation',
]);

export function directories(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith('.') && !skipped.has(e.name))
    .map((e) => join(dir, e.name));
}
export type Repository = { dir: string; name: string; kind: string; monorepo: boolean };

export function repository(dir: string): Repository {
  const pkg = join(dir, 'package.json');
  let data;
  if (existsSync(pkg)) {
    try {
      data = JSON.parse(readFileSync(pkg, 'utf8').replace(/^\uFEFF/, ''));
    } catch {
      throw Error('Не удалось прочитать ' + pkg);
    }
  }
  const name = typeof data?.name === 'string' ? data.name.replace(/^@[^/]+\//, '') : '';
  const marker = Object.keys(markers).find((file) => existsSync(join(dir, file)));
  return {
    dir,
    name:
      (name || basename(dir))
        .normalize()
        .replace(/[^\p{L}\d._-]+/gu, '-')
        .slice(0, 64) || 'galaxy',
    kind: marker ? markers[marker]! : 'каталог',
    monorepo:
      !!data?.workspaces ||
      ['pnpm-workspace.yaml', 'lerna.json', 'nx.json'].some((file) => existsSync(join(dir, file))),
  };
}

// Вложенные пакеты считаем частью первого найденного репозитория. Пользователь
// может отдельно запросить сканирование внутри этого корня.
export function discover(root: string): Repository[] {
  const result: Repository[] = [];
  let visited = 0;
  function scan(parent: string, depth: number) {
    if (++visited > 500 || depth > 3) return;
    let children;
    try {
      children = directories(parent);
    } catch {
      return;
    }
    for (const dir of children) {
      if (
        existsSync(join(dir, 'cognidoc.workspace.json')) ||
        existsSync(join(dir, '.cognidoc-gateway'))
      )
        continue;
      if (Object.keys(markers).some((file) => existsSync(join(dir, file)))) {
        if (basename(dir) === 'cognidoc-gateway' && existsSync(join(dir, 'upstream.mjs'))) continue;
        result.push(repository(dir));
      } else scan(dir, depth + 1);
    }
  }
  scan(root, 1);
  return result.sort((a, b) => a.dir.localeCompare(b.dir));
}

export function asDirectory(input: string, base: string = process.cwd()): string {
  const dir = realpathSync(resolve(base, input.trim().replace(/^"(.*)"$/, '$1')));
  if (!statSync(dir).isDirectory()) throw Error('Нужен каталог — ' + dir);
  return dir;
}

export function managerFor(dir: string): 'npm' | 'pnpm' | 'yarn' | 'bun' {
  for (let parent = dir; ; parent = dirname(parent)) {
    const pkg = join(parent, 'package.json');
    if (existsSync(pkg)) {
      const declared = JSON.parse(
        readFileSync(pkg, 'utf8').replace(/^\uFEFF/, ''),
      ).packageManager?.split('@')[0];
      if (['npm', 'pnpm', 'yarn', 'bun'].includes(declared)) return declared;
    }
    if (existsSync(join(parent, 'pnpm-lock.yaml'))) return 'pnpm';
    if (existsSync(join(parent, 'yarn.lock'))) return 'yarn';
    if (['bun.lockb', 'bun.lock'].some((f) => existsSync(join(parent, f)))) return 'bun';
    if (
      existsSync(join(parent, 'package-lock.json')) ||
      existsSync(join(parent, '.git')) ||
      dirname(parent) === parent
    )
      return 'npm';
  }
}

export function portablePath(base: string, path: string): string {
  return (relative(base, path) || '.').replaceAll('\\', '/');
}
