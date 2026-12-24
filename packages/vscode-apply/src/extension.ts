import * as vscode from 'vscode';
import { ChatView } from './chatView';
import { registerMcp } from './mcp';
import { PlanClient } from './planClient';
import { PlanProvider } from './planProvider';
import { PlanTreeProvider, type PlanTreeItem } from './planTreeProvider';
import { ServerClient } from './serverClient';

export function activate(context: vscode.ExtensionContext) {
  const tree = new PlanTreeProvider();
  const output = vscode.window.createOutputChannel('Cognidoc Apply');
  const provider = new PlanProvider(new PlanClient(new ServerClient()), tree, output);
  const chat = new ChatView(context, provider);
  const view = vscode.window.createTreeView('cognidocApply.plans', { treeDataProvider: tree });

  context.subscriptions.push(
    chat,
    vscode.window.registerWebviewViewProvider('cognidocApply.chat', chat, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    vscode.commands.registerCommand('cognidocApply.openChat', () =>
      vscode.commands.executeCommand('cognidocApply.chat.focus'),
    ),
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

  const reload = () => {
    tree.setPlans([]);
    void provider.refresh();
  };
  context.subscriptions.push(
    vscode.workspace.onDidChangeWorkspaceFolders(reload),
    vscode.workspace.onDidGrantWorkspaceTrust(reload),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('cognidocApply.serverUrl')) reload();
    }),
  );
  const timer = setInterval(() => void provider.refresh(true), 5_000);
  context.subscriptions.push({ dispose: () => clearInterval(timer) });
  void provider.refresh();
  return { mcp: registerMcp(context) };
}

export function deactivate(): void {}
