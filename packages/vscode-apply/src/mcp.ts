import { isAbsolute } from 'node:path';
import * as vscode from 'vscode';

/** VS Code управляет запуском, доверием и разрешениями. Путь к программе задаёт только пользователь. */
export function registerMcp(context: vscode.ExtensionContext) {
  if (!vscode.lm?.registerMcpServerDefinitionProvider) return;
  const changed = new vscode.EventEmitter<void>();
  const definitions = (token: vscode.CancellationToken) => {
    if (!vscode.workspace.isTrusted || token.isCancellationRequested) return [];
    const path = vscode.workspace
      .getConfiguration('cognidocApply')
      .get<string>('mcpServerPath')
      ?.trim();
    if (!path || !isAbsolute(path)) return [];
    return (vscode.workspace.workspaceFolders ?? []).flatMap(({ name, uri }) => {
      if (uri.scheme !== 'file') return [];
      const config = vscode.workspace.getConfiguration('cognidocApply', uri);
      const url = config.get<string>('serverUrl')?.trim();
      if (!url) return [];
      const definition = new vscode.McpStdioServerDefinition(
        'Cognidoc · ' + name,
        'node',
        [path],
        {
          COGNIDOC_PROJECT_DIR: uri.fsPath,
          COGNIDOC_RAG_URL: url,
        },
        context.extension.packageJSON.version,
      );
      definition.cwd = uri;
      return [definition];
    });
  };
  const provider: vscode.McpServerDefinitionProvider<vscode.McpStdioServerDefinition> = {
    provideMcpServerDefinitions: definitions,
    onDidChangeMcpServerDefinitions: changed.event,
    resolveMcpServerDefinition(server, token) {
      return definitions(token).find(
        (d) =>
          d.cwd?.fsPath === server.cwd?.fsPath &&
          d.args[0] === server.args[0] &&
          d.env.COGNIDOC_RAG_URL === server.env.COGNIDOC_RAG_URL,
      );
    },
  };
  context.subscriptions.push(
    changed,
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('cognidocApply')) changed.fire();
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => changed.fire()),
    vscode.workspace.onDidGrantWorkspaceTrust(() => changed.fire()),
    vscode.lm.registerMcpServerDefinitionProvider('cognidocApply.docs', provider),
  );
  return provider;
}
