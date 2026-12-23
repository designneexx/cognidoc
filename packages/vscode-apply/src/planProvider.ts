import { relative } from 'node:path';
import { execute, type ExecuteReport, type Instructions } from '@cognidoc/apply';
import * as vscode from 'vscode';
import { describeGit, reviewGit, type GitWarning } from './gitReview';
import { PlanClient } from './planClient';
import { PlanTreeProvider, type PlanTreeItem } from './planTreeProvider';
import type { PlanLink } from './serverClient';

function assertEditable(projectDir: string, file: string): void {
  const open = vscode.workspace.workspaceFolders?.some(
    ({ uri }) => uri.scheme === 'file' && relative(projectDir, uri.fsPath) === '',
  );
  if (!vscode.workspace.isTrusted || !open) {
    throw new Error('Для применения нужен открытый проект в доверенной рабочей области.');
  }
  const dirty = vscode.workspace.textDocuments.some(
    ({ uri, isDirty }) => isDirty && uri.scheme === 'file' && relative(file, uri.fsPath) === '',
  );
  if (dirty)
    throw new Error('В редакторе есть несохранённые изменения. Сохраните их и обновите план.');
}

export type Review = {
  projectDir: string;
  plan: PlanLink;
  report: ExecuteReport;
  preview: boolean;
};

export class PlanProvider {
  private applying = false;
  onReview?: (result: Review) => void;
  onGitReview?: (id: string, warning?: GitWarning) => void;
  isChecking?: () => boolean;

  get busy() {
    return this.applying;
  }

  constructor(
    private readonly client: PlanClient,
    private readonly tree: PlanTreeProvider,
    private readonly output: vscode.OutputChannel,
  ) {}

  async refresh(silent = false): Promise<void> {
    const folders = vscode.workspace.workspaceFolders;
    if (!vscode.workspace.isTrusted || !folders?.length) return;
    const serverUrl = vscode.workspace
      .getConfiguration('cognidocApply', folders.length === 1 ? folders[0]?.uri : null)
      .get<string>('serverUrl', 'http://localhost:4455');

    try {
      this.tree.setPlans(await this.client.listPlans(serverUrl));
    } catch (error) {
      if (!silent) {
        const message = error instanceof Error ? error.message : String(error);
        void vscode.window.showErrorMessage(message);
      }
    }
  }

  async showPlan(plan: PlanLink): Promise<void> {
    if (!vscode.workspace.isTrusted) {
      void vscode.window.showWarningMessage('Откройте план в доверенной рабочей области.');
      return;
    }
    try {
      const { instructions, dropped } = await this.client.loadPlan(plan);
      this.render(
        plan,
        instructions,
        dropped.map((item) => `${item.where}: ${item.reason}`),
      );
      this.output.show(true);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      void vscode.window.showErrorMessage(`Не удалось загрузить план: ${message}`);
    }
  }

  async applyPlan(plan: PlanLink, root?: string): Promise<void> {
    if (!root && this.isChecking?.()) {
      void vscode.window.showWarningMessage('Дождитесь завершения текущей операции Cognidoc.');
      return;
    }
    if (!vscode.workspace.isTrusted || this.applying) {
      void vscode.window.showWarningMessage(
        this.applying
          ? 'Другой план уже открыт для применения.'
          : 'Для применения нужна доверенная рабочая область.',
      );
      return;
    }
    this.applying = true;
    try {
      await this.review(plan, root);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      void vscode.window.showErrorMessage(`Не удалось применить план: ${message}`);
    } finally {
      this.applying = false;
    }
  }

  private async review(plan: PlanLink, root?: string): Promise<void> {
    let instructions: Instructions;
    let dropped: string[];

    try {
      const loaded = await this.client.loadPlan(plan);
      instructions = loaded.instructions;
      dropped = loaded.dropped.map((item) => `${item.where}: ${item.reason}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      void vscode.window.showErrorMessage(`Не удалось загрузить план: ${message}`);
      return;
    }

    this.render(plan, instructions, dropped);
    this.output.show(true);

    if (instructions.operations.length === 0) {
      void vscode.window.showInformationMessage(
        'В этом плане нет операций для автоматического применения.',
      );
      return;
    }

    const projectDir = root ?? (await PlanProvider.chooseProjectDir());
    if (!projectDir) return;

    const options = {
      projectDir,
      assertEditable: (path: string) => assertEditable(projectDir, path),
    };
    // В этом проходе install только проверяется. Разрешение на запуск запрашивается отдельно.
    const preview = await execute(instructions, { ...options, dryRun: true, allowInstall: true });
    if (preview.failed.length) {
      for (const item of preview.failed)
        this.output.appendLine(`✗ ${item.target} — ${item.status}`);
      const first = preview.failed[0]!;
      this.onReview?.({
        plan,
        projectDir,
        report: { applied: [], failed: preview.failed },
        preview: true,
      });
      void vscode.window.showErrorMessage(`План не применён. ${first.target} — ${first.status}`);
      return;
    }

    // Снимок предпросмотра включает также манифест и lock-файлы для npm install.
    const paths = preview.baseFiles?.map((item) => item.path) ?? [];
    const warning = await reviewGit(projectDir, paths);
    this.onGitReview?.(plan.id, warning);
    const question = 'Применить план «' + instructions.summary + '»?';
    const dialog = {
      modal: true,
      detail: [
        warning && describeGit(warning),
        warning && question,
        projectDir,
        `${instructions.operations.length} операций. Изменения показаны в Cognidoc Apply. Будут созданы резервные копии.`,
        !instructions.baseFiles &&
          'В плане нет исходных версий. Сверьте изменения с текущими файлами.',
        dropped.length && `Пропущено при разборе: ${dropped.length}.`,
      ]
        .filter(Boolean)
        .join('\n'),
    };
    const danger = warning?.level === 'danger';
    const action = danger ? 'Всё равно применить' : 'Применить';
    const confirmed = danger
      ? await vscode.window.showErrorMessage(warning.title, dialog, action)
      : await vscode.window.showWarningMessage(warning?.title ?? question, dialog, action);
    if (confirmed !== action) return;

    const packages = instructions.operations.flatMap((operation) =>
      operation.op === 'install' ? operation.packages : [],
    );
    if (packages.length) {
      const installConfirmed = await vscode.window.showWarningMessage(
        'План устанавливает npm-пакеты. Разрешить npm install?',
        {
          modal: true,
          detail: `${packages.join(', ')}\nУстановка может обращаться к сети и запускать скрипты пакетов.`,
        },
        'Разрешить установку',
      );
      if (installConfirmed !== 'Разрешить установку') return;
    }

    const latest = await reviewGit(projectDir, paths);
    if (
      latest &&
      (latest.level !== warning?.level ||
        (latest.level === 'danger' && latest.files.some((file) => !warning.files.includes(file))))
    ) {
      this.onGitReview?.(plan.id, latest);
      throw new Error(
        'Состояние Git изменилось после подтверждения. Проверьте предупреждение и повторите применение.',
      );
    }
    const report = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: 'Применение плана Cognidoc',
        cancellable: true,
      },
      async (_, token) => {
        const cancel = new AbortController();
        const listener = token.onCancellationRequested(() => cancel.abort());
        try {
          if (token.isCancellationRequested) cancel.abort();
          return await execute(
            { ...instructions, baseFiles: preview.baseFiles },
            { ...options, dryRun: false, allowInstall: packages.length > 0, signal: cancel.signal },
          );
        } finally {
          listener.dispose();
        }
      },
    );
    const lines = [
      ...report.applied.map((item) => `✓ ${item.op} ${item.target} — ${item.status}`),
      ...report.failed.map((item) => `✗ ${item.op} ${item.target} — ${item.status}`),
      report.backupDir ? `Резервные копии: ${report.backupDir}` : '',
    ].filter(Boolean);
    this.output.appendLine('');
    this.output.appendLine('Результат применения:');
    lines.forEach((line) => this.output.appendLine(line));
    this.onReview?.({ plan, projectDir, report, preview: false });

    if (report.failed.length > 0) {
      void vscode.window.showWarningMessage(
        `План выполнен не полностью: ошибок ${report.failed.length}. Подробности — в Cognidoc Apply.`,
      );
    } else {
      void vscode.window.showInformationMessage(
        `План применён: операций ${report.applied.length}.`,
      );
    }
  }

  async applyTreeItem(item: PlanTreeItem | undefined): Promise<void> {
    if (item) await this.applyPlan(item.plan);
  }

  async showTreeItem(item: PlanTreeItem | undefined): Promise<void> {
    if (item) await this.showPlan(item.plan);
  }

  static async chooseProjectDir(): Promise<string | undefined> {
    const folders =
      vscode.workspace.workspaceFolders?.filter(({ uri }) => uri.scheme === 'file') ?? [];
    if (folders.length === 0) {
      void vscode.window.showErrorMessage('Откройте папку проекта на диске, чтобы применять план.');
      return undefined;
    }
    if (folders.length === 1) return folders[0]?.uri.fsPath;

    const selected = await vscode.window.showQuickPick(
      folders.map((folder) => ({
        label: folder.name,
        description: folder.uri.fsPath,
        path: folder.uri.fsPath,
      })),
      { placeHolder: 'Выберите корень проекта Cognidoc' },
    );
    return selected?.path;
  }

  private render(plan: PlanLink, instructions: Instructions, dropped: string[]): void {
    this.output.clear();
    this.output.appendLine(instructions.summary);
    this.output.appendLine(`Источник: ${plan.url}`);
    this.output.appendLine('');

    for (const step of instructions.steps) {
      this.output.appendLine(`${step.order}. ${step.title}`);
      this.output.appendLine(
        `   ${[step.file, step.entity, step.place].filter(Boolean).join(' · ')}`,
      );
      this.output.appendLine(`   ${step.action}`);
      if (step.code) this.output.appendLine(`\n${step.code}\n`);
      if (step.why) this.output.appendLine(`   Почему: ${step.why}`);
    }

    this.output.appendLine('');
    this.output.appendLine('Операции:');
    for (const operation of instructions.operations) {
      const target = operation.op === 'install' ? operation.packages.join(', ') : operation.path;
      this.output.appendLine(
        `- ${operation.op} ${target}${operation.reason ? ` — ${operation.reason}` : ''}`,
      );
      if (operation.op === 'write') this.output.appendLine(operation.content);
      if (operation.op === 'patch')
        this.output.appendLine(`Было:\n${operation.find}\nСтанет:\n${operation.replace}`);
    }

    if (dropped.length > 0) {
      this.output.appendLine('');
      this.output.appendLine('Не удалось разобрать:');
      dropped.forEach((item) => this.output.appendLine(`- ${item}`));
    }
  }
}
