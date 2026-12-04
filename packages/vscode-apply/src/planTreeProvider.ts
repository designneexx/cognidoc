import * as vscode from 'vscode';
import type { PlanLink } from './serverClient';

export class PlanTreeItem extends vscode.TreeItem {
  constructor(readonly plan: PlanLink) {
    super(plan.summary, vscode.TreeItemCollapsibleState.None);
    this.description = plan.id;
    this.tooltip = `${plan.summary}\n${plan.url}`;
    this.contextValue = 'cognidocPlan';
    this.command = {
      command: 'cognidocApply.openPlan',
      title: 'Показать план',
      arguments: [this],
    };
  }
}

/** Дерево доступных планов правок в боковой панели Explorer. */
export class PlanTreeProvider implements vscode.TreeDataProvider<PlanTreeItem> {
  private readonly changed = new vscode.EventEmitter<PlanTreeItem | undefined>();
  readonly onDidChangeTreeData = this.changed.event;
  private plans: PlanLink[] = [];

  getTreeItem(element: PlanTreeItem): vscode.TreeItem {
    return element;
  }

  getChildren(): PlanTreeItem[] {
    return this.plans.map((plan) => new PlanTreeItem(plan));
  }

  setPlans(plans: PlanLink[]): void {
    this.plans = plans;
    this.changed.fire(undefined);
  }

  dispose(): void {
    this.changed.dispose();
  }
}