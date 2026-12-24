import { createHash } from 'node:crypto';
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'pathe';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { execute } from '../execute';
import { loadInstructions } from '../load';
import { parseInstructionsLenient } from '../normalise';
import type { Instructions, Operation } from '../schema';
import { workspaceRootId } from '../target';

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

describe('проект-цель плана', () => {
  const identity = { universe: 'shop', galaxyName: 'billing', projectId: 'payment-db' };
  const write = instructions([{ op: 'write', path: 'index.ts', content: 'new' }]);

  it('определяет физический каталог и обнаруживает смену назначения ссылки после просмотра', async () => {
    const dir = project();
    const a = join(dir, 'a');
    const b = join(dir, 'b');
    const link = join(dir, 'current');
    mkdirSync(a);
    mkdirSync(b);
    symlinkSync(a, link, 'junction');
    const target = { ...identity, rootId: await workspaceRootId(a) };
    const plan = { ...write, target };
    const preview = await execute(plan, options(link, true));
    expect(preview.failed).toEqual([]);
    rmSync(link);
    symlinkSync(b, link, 'junction');
    const report = await execute({ ...plan, baseFiles: preview.baseFiles }, options(link));
    expect(report.failed[0]?.op).toBe('target');
    expect(existsSync(join(b, 'index.ts'))).toBe(false);
  });

  it('проверяет корень даже до пробного применения при совпадающих именах и содержимом', async () => {
    const a = project({ 'index.ts': 'old' });
    const b = project({ 'index.ts': 'old' });
    const target = { ...identity, rootId: await workspaceRootId(a) };
    const plan = parseInstructionsLenient({ ...write, target }).instructions;
    expect(plan.target).toEqual(target);
    for (const dryRun of [true, false]) {
      const access = vi.fn();
      const report = await execute(plan, { ...options(b, dryRun), assertEditable: access });
      expect(report).toMatchObject({ applied: [], failed: [{ op: 'target' }] });
      expect(access).not.toHaveBeenCalled();
    }
    expect(readFileSync(join(b, 'index.ts'), 'utf8')).toBe('old');
    expect(existsSync(join(b, '.cognidoc'))).toBe(false);
    expect((await execute(plan, options(a))).failed).toEqual([]);
    expect(readFileSync(join(a, 'index.ts'), 'utf8')).toBe('new');
  });

  it('не теряет повреждённую привязку при мягком разборе', () => {
    for (const target of [null, {}, { ...identity, rootId: '../' }])
      expect(() => parseInstructionsLenient({ ...write, target })).toThrow('target');
  });

  it('сверяет все ключи ссылки с загруженным JSON, включая потерю привязки', async () => {
    const target = { ...identity, rootId: await workspaceRootId(project()) };
    const { galaxyName, projectId, rootId } = target;
    const query = new URLSearchParams({ galaxyName, projectId, rootId });
    const url = 'http://localhost/build/id?' + query;
    const mock = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => Response.json({ ...write, target }));
    try {
      expect((await loadInstructions(url)).instructions.target).toEqual(target);
      mock.mockResolvedValueOnce(
        Response.json({
          ...write,
          target: { universe: identity.universe, projectName: galaxyName, projectId, rootId },
        }),
      );
      expect(
        (await loadInstructions(url.replace('galaxyName=', 'projectName='))).instructions.target,
      ).toEqual(target);
      await expect(loadInstructions(url + '&projectName=' + galaxyName)).rejects.toThrow(
        'со ссылкой',
      );
      await expect(loadInstructions('http://localhost/build/id')).rejects.toThrow('со ссылкой');
      for (const key of ['galaxyName', 'projectId', 'rootId']) {
        const changed = new URL(url);
        changed.searchParams.set(key, 'other');
        await expect(loadInstructions(changed.href)).rejects.toThrow('со ссылкой');
      }
      await expect(loadInstructions(url + '&rootId=' + rootId)).rejects.toThrow('со ссылкой');
      mock.mockResolvedValueOnce(Response.json(write));
      await expect(loadInstructions(url)).rejects.toThrow('со ссылкой');
    } finally {
      mock.mockRestore();
    }
  });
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
  it('передаёт промежуточный текст между шагами и сохраняет один исходный снимок с CRLF', async () => {
    const original = 'первый\r\nвторой\r\n';
    const root = project({ 'a.ts': original });
    const plan = instructions([
      { op: 'patch', path: 'a.ts', find: 'первый', replace: 'изменение' },
      { op: 'patch', path: 'a.ts', find: 'изменение\nвторой', replace: 'третий\nчетвёртый' },
      { op: 'write', path: 'b.ts', content: 'one' },
      { op: 'patch', path: 'b.ts', find: 'one', replace: 'two' },
    ]);
    const preview = await execute(plan, options(root, true));
    expect(preview.failed).toEqual([]);
    expect(preview.baseFiles).toEqual([
      { path: 'a.ts', sha256: createHash('sha256').update(original).digest('hex') },
      { path: 'b.ts', sha256: null },
    ]);
    expect(readFileSync(join(root, 'a.ts'), 'utf8')).toBe(original);
    expect(existsSync(join(root, 'b.ts'))).toBe(false);
    const { instructions: reviewed } = parseInstructionsLenient({
      ...plan,
      baseFiles: preview.baseFiles,
    });
    expect(reviewed.baseFiles).toEqual(preview.baseFiles);
    const report = await execute(reviewed, options(root));
    expect(report.failed).toEqual([]);
    expect(readFileSync(join(root, 'a.ts'), 'utf8')).toBe('третий\r\nчетвёртый\r\n');
    expect(readFileSync(join(report.backupDir!, 'a.ts'), 'utf8')).toBe(original);
    expect(readFileSync(join(root, 'b.ts'), 'utf8')).toBe('two');
  });

  it('отклоняет повтор изменения уже заменённого якоря в preview', async () => {
    const root = project({ 'a.ts': 'old' });
    const step = { op: 'patch', path: 'a.ts', find: 'old', replace: 'new' } as const;
    const preview = await execute(instructions([step, step]), options(root, true));
    expect(preview.applied).toHaveLength(1);
    expect(preview.failed[0]?.status).toContain('не найден');
    expect(readFileSync(join(root, 'a.ts'), 'utf8')).toBe('old');
  });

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

describe('сверка плана и защита работы пользователя', () => {
  it.each(['write', 'delete'] as const)(
    'конфликт перед %s останавливает весь подтверждённый план',
    async (op) => {
      const root = project({ 'a.ts': 'old' });
      const plan = instructions([
        { op: 'write', path: 'first.ts', content: 'earlier' },
        op === 'write' ? { op, path: 'a.ts', content: 'new' } : { op, path: 'a.ts' },
      ]);
      const { baseFiles } = await execute(plan, options(root, true));
      writeFileSync(join(root, 'a.ts'), 'user edit');
      const report = await execute({ ...plan, baseFiles }, options(root));
      expect(report.applied).toEqual([]);
      expect(report.failed[0]?.status).toContain('конфликт');
      expect(readFileSync(join(root, 'a.ts'), 'utf8')).toBe('user edit');
      expect(existsSync(join(root, 'first.ts'))).toBe(false);
      expect(existsSync(join(root, '.cognidoc'))).toBe(false);
    },
  );

  it('не перезаписывает уже появившийся файл', async () => {
    const root = project({ 'a.ts': 'user edit' });
    const plan = instructions([{ op: 'write', path: 'a.ts', content: 'new' }]);
    const report = await execute(
      { ...plan, baseFiles: [{ path: 'a.ts', sha256: null }] },
      options(root),
    );
    expect(report.failed[0]?.status).toContain('конфликт');
    expect(readFileSync(join(root, 'a.ts'), 'utf8')).toBe('user edit');
  });

  it('не теряет защиту при повреждении или отсутствии снимка целевого файла', async () => {
    const root = project();
    const plan = instructions([{ op: 'write', path: 'new.ts', content: 'new' }]);
    expect(() =>
      parseInstructionsLenient({ ...plan, baseFiles: [{ path: 'new.ts', sha256: 'bad' }] }),
    ).toThrow('baseFiles');
    const report = await execute({ ...plan, baseFiles: [] }, options(root));
    expect(report.failed[0]?.status).toContain('конфликт');
    expect(existsSync(join(root, 'new.ts'))).toBe(false);
  });

  it('проверяет состояние редактора непосредственно перед записью', async () => {
    const root = project({ 'a.ts': 'old' });
    const plan = instructions([{ op: 'write', path: 'a.ts', content: 'new' }]);
    let checks = 0;
    const report = await execute(plan, {
      ...options(root),
      assertEditable(path) {
        expect(path).toBe(join(root, 'a.ts'));
        if (++checks > 1) throw new Error('несохранённый буфер');
      },
    });
    expect(report.failed[0]?.status).toContain('несохранённый буфер');
    expect(readFileSync(join(root, 'a.ts'), 'utf8')).toBe('old');
  });

  it('останавливает очередь при отмене и возвращает выполненные шаги', async () => {
    const root = project();
    const controller = new AbortController();
    const plan = instructions(
      ['one.ts', 'two.ts', 'three.ts'].map((path) => ({ op: 'write', path, content: 'text' })),
    );
    const report = await execute(plan, {
      ...options(root),
      signal: controller.signal,
      assertEditable(path) {
        if (path.endsWith('/two.ts')) controller.abort();
      },
    });
    expect(report.applied.map((a) => a.target)).toEqual(['one.ts']);
    expect(report.failed[0]?.status).toContain('отменено');
    expect(existsSync(join(root, 'two.ts'))).toBe(false);
    expect(existsSync(join(root, 'three.ts'))).toBe(false);
  });

  it('учитывает изменение манифеста при проверке установки без запуска npm', async () => {
    const root = project({ 'package.json': '{}' });
    const plan = instructions([{ op: 'install', packages: ['zod'] }]);
    const denied = await execute(plan, options(root, true));
    expect(denied.failed[0]?.status).toContain('запрещена');
    const previewOptions = { ...options(root, true), allowInstall: true };
    const { baseFiles } = await execute(plan, previewOptions);
    writeFileSync(join(root, 'package.json'), '{"private":true}');
    const report = await execute({ ...plan, baseFiles }, previewOptions);
    expect(report.failed[0]?.status).toContain('конфликт');
  });
});

describe('небезопасные пути', () => {
  it('отказывает записи через ссылку на каталог и жёсткую ссылку на файл', async () => {
    const root = project();
    const outside = project({ 'a.ts': 'unchanged' });
    symlinkSync(outside, join(root, 'linked'), 'junction');
    linkSync(join(outside, 'a.ts'), join(root, 'hard.ts'));
    const plan = instructions(
      ['linked/new.ts', 'hard.ts'].map((path) => ({ op: 'write', path, content: 'text' })),
    );
    const report = await execute(plan, options(root));
    expect(report.failed).toHaveLength(2);
    expect(existsSync(join(outside, 'new.ts'))).toBe(false);
    expect(readFileSync(join(outside, 'a.ts'), 'utf8')).toBe('unchanged');
  });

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
