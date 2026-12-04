import * as vscode from 'vscode';
import { PlanClient } from './planClient';
import { PlanProvider } from './planProvider';
import { PlanTreeProvider, type PlanTreeItem } from './planTreeProvider';
import { ServerClient } from './serverClient';

export function activate(context: vscode.ExtensionContext): void {
  const tree = new PlanTreeProvider();
  const output = vscode.window.createOutputChannel('Cognidoc Apply');
  const provider = new PlanProvider(new PlanClient(new ServerClient()), tree, output);
  const view = vscode.window.createTreeView('cognidocApply.plans', { treeDataProvider: tree });

  context.subscriptions.push(
    tree,
    output,
    view,
    vscode.commands.registerCommand('cognidocApply.refresh', () => provider.refresh()),
    vscode.commands.registerCommand('cognidocApply.openPlan', (item: PlanTreeItem) =>
      provider.showTreeItem(item),
    ),
    vscode.commands.registerCommand('cognidocApply.applyPlan', (item: PlanTreeItem) =>
      provider.applyTreeItem(item),
    ),
  );

  const timer = setInterval(() => void provider.refresh(true), 30_000);
  context.subscriptions.push({ dispose: () => clearInterval(timer) });
  void provider.refresh();
}

export function deactivate(): void {}
