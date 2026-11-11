import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'pathe';
import { afterEach, describe, expect, it } from 'vitest';
import { diffOf, diffsOf, languageOf } from '../planner/diff';

/**
 * Diff-пара для показа.
 *
 * Считать diff здесь больше не нужно: это делает библиотека на фронте.
 * Сервер отвечает за другое — за то, чтобы сравнение шло с настоящим
 * содержимым файла на диске, а не с обрезанной копией из корпуса.
 * Отсюда и проверки: правильный `before`, честный признак нового файла
 * и отсутствие выдуманных правок.
 */

const dirs: string[] = [];

function project(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'cognidoc-diff-'));
  dirs.push(dir);

  for (const [path, content] of Object.entries(files)) {
    const full = join(dir, path);
    // Путь вложенный (`src/a.ts`), и каталога ещё нет: создать его — часть
    // подготовки, а не проверки.
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, 'utf8');
  }

  return dir;
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('diff-пара одной правки', () => {
  it('берёт текущий текст с диска, а не из корпуса', () => {
    const root = project({ 'src/a.ts': 'const a = 1;\n' });
    const diff = diffOf(root, 'src/a.ts', 'const a = 2;\n');

    expect(diff.before).toBe('const a = 1;\n');
    expect(diff.after).toBe('const a = 2;\n');
    expect(diff.added).toBe(false);
  });

  it('не обрезает исходник: сравнение идёт с полным файлом', () => {
    // Корпус режет на 40 000 знаков и дописывает пометку. Если бы diff брал
    // текст оттуда, «before» оказался бы короче файла и фронт показал бы
    // удаление всего хвоста.
    const long = 'x'.repeat(60_000);
    const root = project({ 'src/big.ts': long });
    const diff = diffOf(root, 'src/big.ts', `${long}\n// правка`);

    expect(diff.before.length).toBe(60_000);
    expect(diff.before).not.toContain('обрезан');
  });

  it('отмечает новый файл: сравнивать не с чем', () => {
    const root = project({});
    const diff = diffOf(root, 'src/new.ts', 'export const a = 1;\n');

    expect(diff.added).toBe(true);
    expect(diff.before).toBe('');
    expect(diff.after).toBe('export const a = 1;\n');
  });

  it('пустой файл на диске тоже считается новым', () => {
    const root = project({ 'src/empty.ts': '' });
    const diff = diffOf(root, 'src/empty.ts', 'const a = 1;');

    expect(diff.added).toBe(true);
  });
});

describe('diff по операциям', () => {
  it('берёт только записи: удаления и установки нечего показывать', () => {
    const root = project({ 'src/a.ts': 'const a = 1;\n' });

    const diffs = diffsOf(root, [
      { op: 'write', path: 'src/a.ts', content: 'const a = 2;\n' },
      { op: 'delete', path: 'src/b.ts' },
      { op: 'install', path: undefined },
    ]);

    expect(diffs).toHaveLength(1);
    expect(diffs[0]?.path).toBe('src/a.ts');
  });

  it('пропускает запись без пути: применять её некуда', () => {
    const root = project({});

    expect(diffsOf(root, [{ op: 'write', content: 'x' }])).toEqual([]);
  });

  it('подставляет пустой текст, если содержимого не прислали', () => {
    const root = project({ 'src/a.ts': 'const a = 1;\n' });

    const diffs = diffsOf(root, [{ op: 'write', path: 'src/a.ts' }]);

    expect(diffs[0]?.after).toBe('');
  });
});

describe('язык подсветки', () => {
  it('определяет язык по расширению', () => {
    expect(languageOf('src/a.ts')).toBe('typescript');
    expect(languageOf('src/a.tsx')).toBe('tsx');
    expect(languageOf('src/a.py')).toBe('python');
    expect(languageOf('package.json')).toBe('json');
    expect(languageOf('src/styles.css')).toBe('css');
  });

  it('отдаёт plaintext для неизвестного расширения', () => {
    expect(languageOf('Makefile.weird')).toBe('plaintext');
    expect(languageOf('LICENSE')).toBe('plaintext');
  });
});
