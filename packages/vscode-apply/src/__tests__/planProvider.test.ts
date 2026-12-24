import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { workspaceRootId } from '@cognidoc/apply';
import type { Instructions } from '@cognidoc/apply';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PlanProvider } from '../planProvider';

// Запись и сверку выполняет настоящий apply. Подменены только редактор и запуск npm.
const editor = vi.hoisted(() => ({
  workspace: {
    isTrusted: true,
    getConfiguration: vi.fn(),
    workspaceFolders: [{ uri: { scheme: 'file', fsPath: '' } }],
    textDocuments: [{ uri: { scheme: 'file', fsPath: '' }, isDirty: false }],
  },
  window: {
    showWarningMessage: vi.fn(),
    showInformationMessage: vi.fn(),
    showErrorMessage: vi.fn(),
    withProgress: vi.fn(),
  },
  ProgressLocation: { Notification: 15 },
}));
vi.mock('vscode', () => editor);
vi.mock('@cognidoc/apply', () => import('../../../apply/src/index'));
vi.mock('node:child_process', () => ({
  execFile: vi.fn(() => {
    throw new Error('Установка в тесте запрещена');
  }),
}));

const plan = { id: 'test', url: 'http://localhost:4455/build/test', summary: 'Тест' };
const document = editor.workspace.textDocuments[0]!;
const folder = editor.workspace.workspaceFolders[0]!;
const { window, workspace } = editor;
const output = { appendLine: vi.fn(), clear: vi.fn(), show: vi.fn() };
const loadPlan = vi.fn();
let provider: PlanProvider;
let instructions: Instructions;

beforeEach(() => {
  vi.resetAllMocks();
  folder.uri.fsPath = mkdtempSync(join(tmpdir(), 'cognidoc-review-'));
  document.uri.fsPath = join(folder.uri.fsPath, 'one.ts');
  writeFileSync(document.uri.fsPath, 'prior');
  workspace.isTrusted = true;
  document.isDirty = false;
  window.withProgress.mockImplementation((_, run) =>
    run({}, { onCancellationRequested: () => ({ dispose: vi.fn() }) }),
  );
  instructions = {
    version: 1,
    summary: 'Тест',
    steps: [],
    operations: [{ op: 'write', path: 'one.ts', content: 'edited' }],
  };
  loadPlan.mockResolvedValue({ instructions, dropped: [] });
  type Args = ConstructorParameters<typeof PlanProvider>;
  provider = new PlanProvider(
    { loadPlan } as unknown as Args[0],
    {} as Args[1],
    output as unknown as Args[2],
  );
});

afterEach(() => rmSync(folder.uri.fsPath, { recursive: true, force: true }));
const content = () => readFileSync(document.uri.fsPath, 'utf8');

describe('применение JSON через VS Code', () => {
  it('отказывает плану другого участника до подтверждения и записи', async () => {
    instructions.target = {
      universe: 'shop',
      galaxyName: 'orders',
      projectId: 'db',
      rootId: '0'.repeat(64),
    };
    await provider.applyPlan({ ...plan, target: instructions.target });
    expect(window.showErrorMessage).toHaveBeenCalledWith(expect.stringContaining('другой папки'));
    expect(window.showWarningMessage).not.toHaveBeenCalled();
    expect(content()).toBe('prior');
  });

  it('не загружает план в недоверенной рабочей области', async () => {
    workspace.isTrusted = false;
    await provider.applyPlan(plan);
    expect(loadPlan).not.toHaveBeenCalled();
    expect(content()).toBe('prior');
  });

  it('останавливается до подтверждения при несохранённом буфере', async () => {
    document.isDirty = true;
    await provider.applyPlan(plan);
    expect(window.showErrorMessage).toHaveBeenCalledWith(expect.stringContaining('несохранённые'));
    expect(window.showWarningMessage).not.toHaveBeenCalled();
    expect(content()).toBe('prior');
  });

  it.each(['буфер', 'диск'])('повторно проверяет %s после модального диалога', async (kind) => {
    window.showWarningMessage.mockImplementationOnce(() => {
      if (kind === 'буфер') document.isDirty = true;
      else writeFileSync(document.uri.fsPath, 'user edit');
      return 'Применить';
    });
    await provider.applyPlan(plan);
    expect(output.appendLine).toHaveBeenCalledWith(
      expect.stringContaining(kind === 'буфер' ? 'несохранённые' : 'конфликт'),
    );
    expect(content()).toBe(kind === 'буфер' ? 'prior' : 'user edit');
  });

  it('обрабатывает отказ и позволяет повторно подтвердить тот же план', async () => {
    window.showWarningMessage.mockResolvedValueOnce(undefined).mockResolvedValueOnce('Применить');
    await provider.applyPlan(plan);
    expect(content()).toBe('prior');
    await provider.applyPlan(plan);
    expect(content()).toBe('edited');
  });

  it('обрабатывает отмену через индикатор прогресса', async () => {
    window.showWarningMessage.mockResolvedValueOnce('Применить');
    window.withProgress.mockImplementationOnce((_, run) =>
      run(
        {},
        { isCancellationRequested: true, onCancellationRequested: () => ({ dispose: vi.fn() }) },
      ),
    );
    await provider.applyPlan(plan);
    expect(output.appendLine).toHaveBeenCalledWith(expect.stringContaining('отменено'));
    expect(content()).toBe('prior');
  });

  it('без отдельного разрешения на npm отменяет весь план', async () => {
    instructions.operations.push({ op: 'install', packages: ['zod'] });
    window.showWarningMessage.mockResolvedValueOnce('Применить').mockResolvedValueOnce(undefined);
    await provider.applyPlan(plan);
    expect(window.showWarningMessage).toHaveBeenNthCalledWith(
      2,
      expect.stringContaining('npm install'),
      expect.objectContaining({ modal: true, detail: expect.stringContaining('zod') }),
      'Разрешить установку',
    );
    expect(window.withProgress).not.toHaveBeenCalled();
    expect(content()).toBe('prior');
  });
});
it('сверяет каждый корень отдельно и не показывает в a и c планы для b, d, e', async () => {
  const roots = ['a', 'b', 'c', 'd', 'e'].map((name) =>
    mkdtempSync(join(tmpdir(), 'editor-' + name + '-')),
  );
  const previous = workspace.workspaceFolders;
  try {
    const ids = await Promise.all(roots.map(workspaceRootId));
    const links = [1, 3, 4].map((i) => ({
      ...plan,
      id: String(i),
      target: { rootId: ids[i], galaxyName: 'abcde'[i], projectId: 'galaxy' + i, universe: 'demo' },
    }));
    const listPlans = vi.fn().mockResolvedValue(links);
    const setPlans = vi.fn();
    type Args = ConstructorParameters<typeof PlanProvider>;
    const multi = new PlanProvider(
      { listPlans } as unknown as Args[0],
      { setPlans } as unknown as Args[1],
      output as unknown as Args[2],
    );
    workspace.getConfiguration.mockImplementation((_, uri) => ({
      get: () => 'http://localhost:' + (5700 + roots.indexOf(uri.fsPath)),
    }));
    const folders = roots.map((fsPath) => ({ uri: { scheme: 'file', fsPath } }));
    workspace.workspaceFolders = folders;
    await multi.refresh();
    for (const [i, id] of ids.entries())
      expect(listPlans).toHaveBeenCalledWith('http://localhost:' + (5700 + i), id);
    expect(
      setPlans.mock.calls[0]?.[0].map((p: { folder: { path: string } }) => p.folder.path),
    ).toEqual([roots[1], roots[3], roots[4]]);
    for (const [i, f] of folders.entries()) {
      workspace.workspaceFolders = [f];
      await multi.refresh();
      expect(setPlans.mock.calls.at(-1)?.[0]).toHaveLength([1, 3, 4].includes(i) ? 1 : 0);
    }
    await multi.applyTreeItem({ plan: setPlans.mock.calls[0]?.[0][0] } as Parameters<
      PlanProvider['applyTreeItem']
    >[0]);
    expect(window.showErrorMessage).toHaveBeenCalledWith(
      expect.stringContaining('Папка или сервер изменились'),
    );
  } finally {
    workspace.workspaceFolders = previous;
    for (const path of roots) rmSync(path, { recursive: true, force: true });
  }
});
