import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * Загрузка конфига в отдельном процессе Node.
 *
 * Разница принципиальная. Vitest подменяет динамический `import()`, и
 * TypeScript-конфиг он разбирает своим трансформером — то есть проверялся бы
 * не наш загрузчик, а он. Настоящий CLI исполняется обычным Node, и поведение
 * там другое: `export =` в `.cts` родной парсер Node не понимает, и файл
 * обязан уйти в сборку.
 *
 * Поэтому здесь запускается `node -e` с импортом уже собранного пакета:
 * ровно то, что делает `npx cognidoc`.
 */

const DIST = pathToFileURL(join(process.cwd(), 'packages', 'config', 'dist', 'index.cjs')).href;

const HARNESS = `
const { loadProjectConfig } = await import(${JSON.stringify(DIST)});
const [start] = process.argv.slice(1);

try {
  const result = await loadProjectConfig({ start });
  process.stdout.write(JSON.stringify({ ok: true, ...result }));
} catch (error) {
  process.stdout.write(JSON.stringify({ ok: false, message: String(error?.message ?? error) }));
}
`;

export type SubprocessResult =
  | { ok: true; path: string | undefined; settings: Record<string, unknown> }
  | { ok: false; message: string };

export function loadInNode(dir: string): SubprocessResult {
  const output = execFileSync(process.execPath, ['--input-type=module', '-e', HARNESS, dir], {
    encoding: 'utf-8',
  });

  return JSON.parse(output) as SubprocessResult;
}

/** Проект во временном каталоге: файлы пишутся как есть, без обвязки. */
export function projectWith(files: Record<string, string>): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'cognidoc-formats-'));

  for (const [name, content] of Object.entries(files)) {
    const full = join(dir, name);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, content, 'utf-8');
  }

  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}
