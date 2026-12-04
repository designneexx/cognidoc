import { execute, type Instructions } from '@cognidoc/apply';
import * as vscode from 'vscode';
import { PlanClient } from './planClient';
import { PlanTreeProvider, type PlanTreeItem } from './planTreeProvider';
import type { PlanLink } from './serverClient';

export class PlanProvider {
  constructor(
    private readonly client: PlanClient,
    private readonly tree: PlanTreeProvider,
    private readonly output: vscode.OutputChannel,
  ) {}

  async refresh(silent = false): Promise<void> {
    const serverUrl = vscode.workspace
      .getConfiguration('cognidocApply')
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
    try {
      const { instructions, dropped } = await this.client.loadPlan(plan);
      this.render(plan, instructions, dropped.map((item) => `${item.where}: ${item.reason}`));
      this.output.show(true);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      void vscode.window.showErrorMessage(`Не удалось загрузить план: ${message}`);
    }
  }

  async applyPlan(plan: PlanLink): Promise<void> {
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
      void vscode.window.showInformationMessage('В этом плане нет операций для автоматического применения.');
      return;
    }

    const confirmed = await vscode.window.showWarningMessage(
      `Применить план «${instructions.summary}»?`,
      {
        modal: true,
        detail: `${instructions.operations.length} операций. Перед изменением существующих файлов создаются резервные копии.`,
      },
      'Применить',
    );
    if (confirmed !== 'Применить') return;

    const installs = instructions.operations.some((operation) => operation.op === 'install');
    let allowInstall = false;
    if (installs) {
      const installConfirmed = await vscode.window.showWarningMessage(
        'План устанавливает npm-пакеты. Разрешить npm install?',
        { modal: true, detail: 'Установка запускает npm и может обращаться к сети.' },
        'Разрешить установку',
      );
      if (installConfirmed !== 'Разрешить установку') return;
      allowInstall = true;
    }

    const projectDir = await this.chooseProjectDir();
    if (!projectDir) return;

    const report = await execute(instructions, { projectDir, dryRun: false, allowInstall });
    const lines = [
      ...report.applied.map((item) => `✓ ${item.op} ${item.target} — ${item.status}`),
      ...report.failed.map((item) => `✗ ${item.op} ${item.target} — ${item.status}`),
      report.backupDir ? `Резервные копии: ${report.backupDir}` : '',
    ].filter(Boolean);
    this.output.appendLine('');
    this.output.appendLine('Результат применения:');
    lines.forEach((line) => this.output.appendLine(line));

    if (report.failed.length > 0) {
      void vscode.window.showWarningMessage(
        `План выполнен не полностью: ошибок ${report.failed.length}. Подробности — в Cognidoc Apply.`,
      );
    } else {
      void vscode.window.showInformationMessage(`План применён: операций ${report.applied.length}.`);
    }
  }

  async applyTreeItem(item: PlanTreeItem | undefined): Promise<void> {
    if (item) await this.applyPlan(item.plan);
  }

  async showTreeItem(item: PlanTreeItem | undefined): Promise<void> {
    if (item) await this.showPlan(item.plan);
  }

  private async chooseProjectDir(): Promise<string | undefined> {
    const folders = vscode.workspace.workspaceFolders ?? [];
    if (folders.length === 0) {
      void vscode.window.showErrorMessage('Откройте папку проекта, чтобы применять план.');
      return undefined;
    }
    if (folders.length === 1) return folders[0]?.uri.fsPath;

    const selected = await vscode.window.showQuickPick(
      folders.map((folder) => ({ label: folder.name, description: folder.uri.fsPath, path: folder.uri.fsPath })),
      { placeHolder: 'Выберите корень проекта для применения плана' },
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
      this.output.appendLine(`   ${[step.file, step.entity, step.place].filter(Boolean).join(' · ')}`);
      this.output.appendLine(`   ${step.action}`);
      if (step.code) this.output.appendLine(`\n${step.code}\n`);
      if (step.why) this.output.appendLine(`   Почему: ${step.why}`);
    }

    this.output.appendLine('');
    this.output.appendLine('Операции:');
    for (const operation of instructions.operations) {
      const target = operation.op === 'install' ? operation.packages.join(', ') : operation.path;
      this.output.appendLine(`- ${operation.op} ${target}${operation.reason ? ` — ${operation.reason}` : ''}`);
    }

    if (dropped.length > 0) {
      this.output.appendLine('');
      this.output.appendLine('Не удалось разобрать:');
      dropped.forEach((item) => this.output.appendLine(`- ${item}`));
    }
  }
}