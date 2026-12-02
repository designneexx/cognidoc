import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'pathe';
import { afterEach, describe, expect, it } from 'vitest';
import { execute } from '../execute';
import type { Instructions, Operation } from '../schema';

/**
 * Применение создания файла.
 *
 * Главное здесь — граница между «создать» и «перезаписать»: от неё зависит
 * резервная копия. Второе — побочные эффекты: пробный запуск обязан ничего
 * не трогать, включая каталоги и копии, иначе «предпросмотр» меняет проект.
 */

const dirs: string[] = [];

function project(files: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), 'cognidoc-exec-'));

  dirs.push(dir);

  for (const [path, content] of Object.entries(files)) {
    const full = join(dir, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, 'utf8');
  }

  return dir;
}

function instructions(operations: Operation[]): Instructions {
  return { version: 1, summary: 'правка', steps: [], operations };
}

const options = (projectDir: string, dryRun = false) => ({
  projectDir,
  dryRun,
  allowInstall: false,
});

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('write создаёт файл', () => {
  it('создаёт каталоги и записывает содержимое', async () => {
    const root = project();
    const report = await execute(
      instructions([{ op: 'write', path: 'src/ui/Select.tsx', content: 'export const X = 1;\n' }]),
      options(root),
    );

    expect(report.applied[0]?.status).toBe('создан');
    expect(readFileSync(join(root, 'src/ui/Select.tsx'), 'utf8')).toBe('export const X = 1;\n');
    // Копировать нечего: файла до операции не было.
    expect(report.backupDir).toBeUndefined();
    expect(existsSync(join(root, '.cognidoc'))).toBe(false);
  });

  it('при перезаписи сохраняет прежнее содержимое в резервную копию', async () => {
    const root = project({ 'src/a.ts': 'export const a = 1;\n' });
    const report = await execute(
      instructions([{ op: 'write', path: 'src/a.ts', content: 'export const a = 2;\n' }]),
      options(root),
    );

    expect(report.applied[0]?.status).toBe('перезаписан');
    expect(report.backupDir).toBeTruthy();
    expect(readFileSync(join(report.backupDir!, 'src/a.ts'), 'utf8')).toBe('export const a = 1;\n');
    expect(readFileSync(join(root, 'src/a.ts'), 'utf8')).toBe('export const a = 2;\n');
  });
});

describe('пробный запуск', () => {
  it('не создаёт файлов, каталогов и копий', async () => {
    const root = project({ 'src/a.ts': 'export const a = 1;\n' });

    const report = await execute(
      instructions([
        { op: 'write', path: 'src/new/deep/Select.tsx', content: 'x' },
        { op: 'write', path: 'src/a.ts', content: 'y' },
        { op: 'install', packages: ['needed-package'] },
      ]),
      { ...options(root, true), allowInstall: true },
    );

    expect(report.applied.map((item) => item.status)).toEqual([
      'создал бы',
      'перезаписал бы',
      'установил бы',
    ]);
    expect(existsSync(join(root, 'src/new'))).toBe(false);
    expect(readFileSync(join(root, 'src/a.ts'), 'utf8')).toBe('export const a = 1;\n');
    expect(existsSync(join(root, '.cognidoc'))).toBe(false);
    expect(report.backupDir).toBeUndefined();
  });
});

describe('небезопасные пути', () => {
  it('отказывает выходу за корень, абсолютному пути и служебному файлу', async () => {
    const root = project();
    const report = await execute(
      instructions([
        { op: 'write', path: '../outside.ts', content: 'x' },
        { op: 'write', path: 'C:/tmp/outside.ts', content: 'x' },
        { op: 'write', path: '.env', content: 'TOKEN=x' },
      ]),
      options(root),
    );

    expect(report.applied).toEqual([]);
    expect(report.failed).toHaveLength(3);
    expect(report.failed[0]?.status).toContain('за пределы проекта');
    expect(report.failed[1]?.status).toContain('абсолютный путь');
    expect(report.failed[2]?.status).toContain('изменять нельзя');
    expect(existsSync(join(root, 'outside.ts'))).toBe(false);
  });

  it('patch не создаёт файл: для нового нужна операция write', async () => {
    const root = project();
    const report = await execute(
      instructions([{ op: 'patch', path: 'src/none.ts', find: 'a', replace: 'b' }]),
      options(root),
    );

    expect(report.applied).toEqual([]);
    expect(report.failed[0]?.status).toContain('файла нет');
    expect(existsSync(join(root, 'src/none.ts'))).toBe(false);
  });
});
