import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';

/**
 * Временный проект на диске. Сканер и резолвер путей работают с настоящей
 * файловой системой, поэтому и проверять их надо на настоящей: подмена fs
 * скрыла бы ровно тот класс ошибок, из-за которого прежняя версия читала
 * файлы не оттуда.
 */
export function makeProject(files: Record<string, string>): {
  rootDir: string;
  cleanup: () => void;
} {
  const rootDir = mkdtempSync(join(tmpdir(), 'cognidoc-'));

  for (const [relPath, content] of Object.entries(files)) {
    const absPath = join(rootDir, relPath);
    mkdirSync(dirname(absPath), { recursive: true });
    writeFileSync(absPath, content, 'utf-8');
  }

  return {
    rootDir,
    cleanup: () => rmSync(rootDir, { recursive: true, force: true }),
  };
}
