/** Integration test for the disposable parcel-ts fixture, run in a real Extension Host. */
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createServer } = require('node:http');
const vscode = require('vscode');
const ts = require('typescript');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');

exports.run = async function run() {
  const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  const expected = process.env.COGNIDOC_TEST_WORKSPACE;
  assert.ok(
    expected &&
      root &&
      path.relative(root, expected) === '' &&
      path.basename(root) === 'agent-demo',
  );
  const file = path.join(root, 'src', 'quote.ts');
  const original = await fs.readFile(file, 'utf8');
  const marker = 'parcel.express ? 180 : 0';
  assert.equal(original.split(marker).length, 2);
  const report = [];
  const log = async (message) => {
    report.push(message);
    await fs.writeFile(path.join(root, '..', 'host-results.json'), JSON.stringify(report, null, 2));
  };
  await log({ version: vscode.version, workspace: root, trusted: vscode.workspace.isTrusted });
  assert.ok(vscode.workspace.isTrusted);
  const extension = vscode.extensions.all.find((e) =>
    e.packageJSON.contributes?.views?.explorer?.some((v) => v.id === 'cognidocApply.plans'),
  );
  assert.ok(extension, 'Cognidoc Apply not loaded');
  const { mcp } = await extension.activate();
  assert.ok(mcp);
  await vscode.commands.executeCommand('cognidocApply.refresh');
  const cancel = new vscode.CancellationTokenSource();
  const definitions = await mcp.provideMcpServerDefinitions(cancel.token);
  assert.equal(definitions.length, 1);
  const server = await mcp.resolveMcpServerDefinition(definitions[0], cancel.token);
  assert.equal(server.cwd.fsPath, root);
  cancel.cancel();
  assert.deepEqual(await mcp.provideMcpServerDefinitions(cancel.token), []);
  cancel.dispose();
  await log({ provider: server.label, command: server.command });
  const client = new Client({ name: 'cognidoc-extension-smoke', version: '1' });
  let fallback;
  try {
    await client.connect(
      new StdioClientTransport({
        command: server.command,
        args: server.args,
        env: server.env,
        cwd: root,
        stderr: 'inherit',
      }),
    );
    const tools = (await client.listTools()).tools.map((t) => t.name);
    await log({ tools });
    const call = async (name, args) => {
      const response = await client.callTool({ name, arguments: args }, undefined, {
        timeout: 240000,
      });
      const text = response.content[0].text;
      assert.ok(!response.isError, text.slice(0, 400));
      return text;
    };
    assert.match(await call('docs_find', { query: 'calculateQuote' }), /calculateQuote/);
    const node = await call('docs_node', { name: 'calculateQuote', path: 'src/quote.ts' });
    assert.match(node, /shippingCharge/);
    assert.match(node, /src\/main.ts/);
    const context = await call('docs_gather', { query: 'calculateQuote', snippets: true });
    assert.ok(context.includes(marker));
    await log('context, callers, dependencies and source verified');
    const task =
      'Только в src/quote.ts в calculateQuote изменить доплату за экспресс-доставку с 180 на 200 рублей. Остальное оставить без изменений.';
    const plan = JSON.parse(await call('docs_plan', { task }));
    assert.equal(plan.stale, false);
    assert.deepEqual(plan.plan.operations, []);
    assert.ok(plan.plan.steps.some((step) => step.file === 'src/quote.ts'));
    assert.ok(plan.files.some((f) => f.path === 'src/quote.ts' && f.state === 'unchanged'));
    assert.equal(JSON.parse(await call('docs_plan', { task })).planId, plan.planId);
    await log({ planId: plan.planId, steps: plan.plan.steps.length, files: plan.files.length });
    const doc = await vscode.workspace.openTextDocument(file);
    assert.equal(doc.isDirty, false);
    const offset = original.indexOf(marker);
    const edit = new vscode.WorkspaceEdit();
    edit.replace(
      doc.uri,
      new vscode.Range(doc.positionAt(offset), doc.positionAt(offset + marker.length)),
      marker.replace('180', '200'),
    );
    assert.ok(await vscode.workspace.applyEdit(edit));
    assert.ok(doc.isDirty);
    fallback = createServer((_req, res) => {
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          summary: 'Dirty document guard',
          steps: [],
          operations: [{ op: 'write', path: 'src/quote.ts', content: '// must not be written' }],
        }),
      );
    });
    await new Promise((resolve) => fallback.listen(0, '127.0.0.1', resolve));
    await vscode.commands.executeCommand('cognidocApply.applyPlan', {
      plan: {
        summary: 'Dirty document guard',
        id: 'preview',
        url: 'http://127.0.0.1:' + fallback.address().port + '/build/preview',
      },
    });
    assert.equal(await fs.readFile(file, 'utf8'), original);
    assert.ok(doc.isDirty && doc.getText().includes(marker.replace('180', '200')));
    await log('dirty buffer and disk preserved');
    assert.ok(await doc.save());
    const config = ts.readConfigFile(path.join(root, 'tsconfig.json'), ts.sys.readFile);
    assert.equal(config.error, undefined);
    const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, root, { noEmit: true });
    assert.deepEqual(parsed.errors, []);
    const program = ts.createProgram(parsed.fileNames, parsed.options);
    assert.deepEqual(
      ts.getPreEmitDiagnostics(program).map((d) => d.messageText),
      [],
    );
    await log('TypeScript noEmit passed on edited workspace');
    const after = await call('docs_gather', { query: 'calculateQuote', snippets: true });
    assert.ok(after.includes(marker.replace('180', '200')));
    const status = JSON.parse(
      await call('docs_plan_status', {
        planId: plan.planId,
        checks: [{ name: 'TypeScript noEmit and VS Code reread', outcome: 'passed' }],
      }),
    );
    assert.equal(status.stale, true);
    assert.equal(status.files.find((f) => f.path === 'src/quote.ts').state, 'modified');
    assert.equal(status.checksReportedByAgent[0].outcome, 'passed');
    await log('saved change, fresh snippets and verification feedback confirmed');
  } catch (error) {
    await log(String(error.stack ?? error).slice(0, 1800));
    throw error;
  } finally {
    fallback?.close();
    await client.close();
    const disk = await fs.readFile(file, 'utf8');
    if (disk === original.replace(marker, marker.replace('180', '200')))
      await fs.writeFile(file, original);
  }
};
