import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Instructions } from '@cognidoc/apply';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PlanProvider } from '../planProvider';

// Запись и сверку выполняет настоящий apply. Подменены только редактор и запуск npm.
const editor = vi.hoisted(() => ({
  workspace: {
    isTrusted: true,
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
