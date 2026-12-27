import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { workspaceRootId, type PlanTarget } from '@cognidoc/apply';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as vscode from 'vscode';
import type { Row, SharedChat } from '../chatSync';
import { ChatView } from '../chatView';
import { checksFor, diagnostic, runCheck } from '../checks';
import { PlanClient } from '../planClient';
import { PlanProvider } from '../planProvider';
import { RagClient, localOrigin } from '../ragClient';
import { ServerClient } from '../serverClient';

const editor = vi.hoisted(() => {
  const disposable = () => ({ dispose() {} });
  const output = {
    append: vi.fn(),
    appendLine: vi.fn(),
    clear: vi.fn(),
    show: vi.fn(),
    dispose: vi.fn(),
  };
  return {
    ProgressLocation: { Notification: 15 },
    Uri: {
      file: (fsPath: string) => ({ fsPath }),
      from: (spec: { path: string }) => ({ toString: () => spec.path }),
      joinPath: (uri: { fsPath: string }, file: string) => ({ fsPath: uri.fsPath + '/' + file }),
    },
    commands: { executeCommand: vi.fn() },
    workspace: {
      workspaceFolders: [{ uri: { scheme: 'file', fsPath: '' } }],
      textDocuments: [] as { uri: { fsPath: string; scheme: string }; isDirty: boolean }[],
      getWorkspaceFolder: vi.fn(),
      onDidSaveTextDocument: vi.fn(),
      onDidChangeTextDocument: disposable,
      onDidCloseTextDocument: disposable,
      isTrusted: true,
      getConfiguration: vi.fn(),
      onDidChangeConfiguration: disposable,
      onDidChangeWorkspaceFolders: disposable,
      registerTextDocumentContentProvider: disposable,
    },
    window: {
      showQuickPick: vi.fn(),
      showWarningMessage: vi.fn(),
      showInformationMessage: vi.fn(),
      showErrorMessage: vi.fn(),
      createOutputChannel: () => output,
      withProgress: vi.fn((_, run) => run({}, { onCancellationRequested: disposable })),
    },
  };
});
vi.mock('vscode', () => editor);
vi.mock('@cognidoc/apply', () => import('../../../apply/src/index'));

let root: string;
let address: string;
let server: ReturnType<typeof createServer>;
let panel: ChatView;
let send: (msg: Record<string, unknown>) => Promise<void>;
let state: {
  entries: { content: string; progress?: import('../planProgress').PlanProgress }[];
  proposalId?: string;
  busy: boolean;
  blocked?: string[];
  warning?: { level: string; title: string; detail: string };
  feedback?: string;
  apply: boolean;
  stale: boolean;
  files: string[];
  active?: string;
  chats: { id: string; title: string; pinned: boolean; live: boolean }[];
  remote: boolean;
  galaxy?: string;
};
let world = false;
let chatScope = 'scope-id';
let change: Row | undefined;
let proposed: unknown[] = [];
let publication: string;
let target: PlanTarget | undefined;
let requestedPlan: URL | undefined;
let version: string;
let wrongRoot: boolean;
let incomplete: boolean;
let wikiEvents: unknown[] | undefined;
let holdPlan: boolean;
let reloaded: number;
const posts: Record<string, unknown>[] = [];
const file = 'price.js';
const contents = () => readFileSync(join(root, file), 'utf8');
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const error = () => state.entries.at(-1)?.content;

beforeEach(async () => {
  vi.clearAllMocks();
  root = mkdtempSync(join(tmpdir(), 'cognidoc-chat-'));
  publication = 'initial';
  target = undefined;
  world = false;
  chatScope = 'scope-id';
  change = undefined;
  proposed = [];
  requestedPlan = undefined;
  version = '1';
  wrongRoot = false;
  incomplete = false;
  wikiEvents = undefined;
  holdPlan = false;
  reloaded = 0;
  posts.length = 0;
  writeFileSync(join(root, file), publication);
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({
      scripts: {
        test: 'node check.cjs',
        start: 'node price.js',
        typecheck: 'node --check price.js',
      },
    }),
  );
  writeFileSync(
    join(root, 'check.cjs'),
    "if (require('fs').readFileSync('price.js','utf8') !== 'fixed') { console.error('Wrong total API_KEY=do-not-send'); process.exitCode=1; }",
  );
  writeFileSync(
    join(root, 'generate.cjs'),
    "const fs=require('fs'); fs.writeFileSync('args.txt', process.argv.slice(2).join(' ')); fs.copyFileSync('price.js','published.txt')",
  );
  const builds = new Map<string, unknown>();
  server = createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url?.startsWith('/api/documentation?published=1&rootId=')) {
      const generated = existsSync(join(root, 'published.txt'));
      const snapshot = generated ? readFileSync(join(root, 'published.txt'), 'utf8') : publication;
      res.setHeader('X-Source-Root', encodeURIComponent(wrongRoot ? join(root, 'another') : root));
      res.setHeader('X-Cognidoc-Plan-Context', '1');
      if (world) {
        res.setHeader('X-Cognidoc-Chats', '1');
        res.setHeader('X-Cognidoc-World', '1');
      }
      if (target) res.setHeader('X-Cognidoc-Target', encodeURIComponent(JSON.stringify(target)));
      res.setHeader('etag', generated ? hash(snapshot) : version);
      res.end(
        JSON.stringify({
          generation: {
            mode: 'full',
            nodeGraph: true,
            complete: true,
            fileFingerprints: { [file]: hash(snapshot) },
          },
        }),
      );
    } else if (req.url === '/api/health') {
      res.end(JSON.stringify({ chatScope, world: true }));
    } else if (req.url?.startsWith('/api/chats')) {
      const url = new URL(req.url, address);
      if (
        url.searchParams.get('chatScope') !== chatScope ||
        url.searchParams.get('rootId') !== target?.rootId
      ) {
        res.statusCode = 412;
        res.end();
        return;
      }
      if (req.method === 'GET') {
        const cursor = change?.revision ?? 0;
        res.end(
          JSON.stringify({
            cursor,
            items: change && cursor > Number(url.searchParams.get('after')) ? [change] : [],
          }),
        );
      } else {
        let body = '';
        for await (const part of req) body += part;
        const { chat, revision } = body
          ? JSON.parse(body)
          : { revision: Number(url.searchParams.get('revision')), chat: null };
        if (revision !== (change?.revision ?? 0)) res.statusCode = 409;
        else change = { id: url.pathname.split('/').at(-1)!, revision: revision + 1, chat };
        res.end(JSON.stringify(change));
      }
    } else if (req.url === '/api/reload') {
      reloaded++;
      res.end(JSON.stringify({ pages: 5 }));
    } else if (req.url?.startsWith('/build/')) {
      requestedPlan = new URL(req.url, address);
      res.end(JSON.stringify(builds.get(requestedPlan.pathname.slice(7))));
    } else if (req.url?.startsWith('/api/builds'))
      res.end(JSON.stringify({ plans: proposed, world, target }));
    else {
      let data = '';
      req.setEncoding('utf8');
      for await (const chunk of req) data += chunk;
      posts.push(JSON.parse(data));
      res.setHeader('Content-Type', 'text/event-stream');
      if (req.url === '/api/chat') {
        if (wikiEvents) {
          res.end(wikiEvents.map((event) => 'data: ' + JSON.stringify(event) + '\n\n').join(''));
          return;
        }
        const stream = Buffer.from(
          ': ping\r\n\r\ndata: {"type":"delta","text":"Черновик"}\r\n\r\ndata: {"type":"answer-done","text":"Итог"}\n\n',
        );
        res.write(stream.subarray(0, stream.indexOf('Ч') + 1));
        await new Promise((resolve) => setTimeout(resolve, 10));
        res.write(stream.subarray(stream.indexOf('Ч') + 1));
        res.end(incomplete ? '' : 'data: {"type":"done","sources":["price.js"]}');
      } else {
        for (const event of [
          { type: 'stage', stage: 'select', note: 'Выбираю файлы' },
          {
            type: 'selection',
            edit: [file],
            read: ['config.js'],
            create: ['next.js'],
            missing: ['lost.js'],
          },
          { type: 'reading', path: file, chars: 164, editable: true, content: 'partial' },
          { type: 'reading', path: file, chars: 300, editable: true, content: 'chunks' },
          { type: 'stage', stage: 'write', note: 'Готовлю шаги' },
          { type: 'step', step: { file, title: 'Правка', action: 'Расчёт суммы' } },
          { type: 'summary', text: 'Черновик' },
        ])
          res.write('data: ' + JSON.stringify(event) + '\n\n');
        if (holdPlan) return;
        res.write('data: {"type":"stage","stage":"diff","note":"Сравниваю"}\n\n');
        const id = randomUUID();
        const before = contents();
        const after = before === 'initial' ? 'wrong' : 'fixed';
        const plan = {
          version: 1,
          target,
          summary: 'Изменить цену',
          steps: [],
          baseFiles: [{ path: file, sha256: hash(before) }],
          operations: [{ op: 'write', path: file, content: after }],
        };
        builds.set(id, plan);
        if (world && target) {
          const other = {
            ...target,
            galaxyName: 'склад',
            rootId: '9'.repeat(64),
            projectId: 'db2',
          };
          const entry = (dest: PlanTarget) => ({
            id: dest === target ? id : randomUUID(),
            target: dest,
            url:
              address +
              '/build/' +
              id +
              '?' +
              new URLSearchParams({
                galaxyName: dest.galaxyName,
                projectId: dest.projectId,
                rootId: dest.rootId,
              }),
            summary: 'Изменить цену',
            operations: 1,
            plan: {
              ...plan,
              target: dest,
              diffs: [{ path: dest === target ? file : 'other.js', before, after }],
            },
          });
          proposed = [entry(other), entry(target)];
          res.write(
            'data: ' +
              JSON.stringify({
                type: 'galaxy-plan',
                galaxyName: other.galaxyName,
                ...entry(other),
              }) +
              '\n\n',
          );
          res.end('data: ' + JSON.stringify({ type: 'done', plans: proposed }));
          return;
        }
        res.end(
          'data: ' +
            JSON.stringify({
              type: 'done',
              id,
              url: 'https://invalid.invalid/',
              target,
              plan: { ...plan, diffs: [{ path: file, before, after }] },
            }) +
            '\n\n',
        );
      }
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address();
  if (!port || typeof port === 'string') throw new Error();
  address = 'http://127.0.0.1:' + port.port;
  editor.workspace.isTrusted = true;
  editor.workspace.textDocuments = [];
  editor.workspace.getWorkspaceFolder.mockReturnValue(editor.workspace.workspaceFolders[0]);
  editor.workspace.workspaceFolders[0]!.uri.fsPath = root;
  editor.workspace.getConfiguration.mockReturnValue({
    get: (name: string) =>
      (
        ({ serverUrl: address, generatorPath: join(root, 'generate.cjs'), checks: [] }) as Record<
          string,
          unknown
        >
      )[name],
  });
  editor.window.showWarningMessage.mockImplementation((_text, _detail, action) => action);
  editor.window.showQuickPick.mockImplementation((items) =>
    items.filter((item: { label: string }) => item.label !== 'npm run start'),
  );
  const provider = new PlanProvider(
    new PlanClient(new ServerClient()),
    { setPlans: vi.fn() } as unknown as ConstructorParameters<typeof PlanProvider>[1],
    editor.window.createOutputChannel() as unknown as vscode.OutputChannel,
  );
  const storage = new Map();
  panel = new ChatView(
    {
      subscriptions: [],
      extensionUri: { fsPath: fileURLToPath(new URL('../../', import.meta.url)) },
      workspaceState: {
        get: (key: string) => storage.get(key),
        update: (key: string, value: unknown) => storage.set(key, value),
      },
    } as unknown as vscode.ExtensionContext,
    provider,
  );
  panel.resolveWebviewView({
    onDidDispose: vi.fn(),
    webview: {
      onDidReceiveMessage: (listener: typeof send) => {
        send = listener;
      },
      postMessage: (msg: typeof state & { type: string }) => {
        if (msg.type === 'state') state = msg;
      },
      asWebviewUri: () => 'media',
      cspSource: 'https://test.invalid',
    },
  } as unknown as vscode.WebviewView);
});

afterEach(async () => {
  panel?.dispose();
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(root, { recursive: true, force: true });
});

describe('Cognidoc в боковой панели', () => {
  it('сохраняет привязку участника в задаче, ссылке и JSON при применении', async () => {
    const rootId = await workspaceRootId(root);
    target = { universe: 'shop', galaxyName: 'касса', projectId: 'db', rootId };
    await send({ type: 'mode', mode: 'plan' });
    await send({ type: 'send', text: 'Цена' });
    expect(posts[0]?.target).toEqual(target);
    expect(state.apply).toBe(true);
    await send({ type: 'apply', id: state.proposalId });
    expect(requestedPlan?.origin).toBe(address);
    expect(Object.fromEntries(requestedPlan!.searchParams)).toEqual({
      galaxyName: 'касса',
      projectId: 'db',
      rootId,
    });
    expect(contents()).toBe('wrong');
  });

  it('останавливается при смене участника на том же порту до скачивания плана', async () => {
    target = {
      universe: 'shop',
      galaxyName: 'касса',
      projectId: 'db',
      rootId: await workspaceRootId(root),
    };
    await send({ type: 'mode', mode: 'plan' });
    await send({ type: 'send', text: 'Цена' });
    const id = state.proposalId;
    expect(id).toBeTruthy();
    target = { ...target, projectId: 'another' };
    await send({ type: 'apply', id });
    expect(error()).toContain('изменил');
    expect(requestedPlan).toBeUndefined();
    expect(contents()).toBe('initial');
  });

  it('явно блокирует запрос до сохранения, затем разрешает повтор без автоматической отправки', async () => {
    await send({ type: 'mode', mode: 'plan' });
    const dirty = { uri: { scheme: 'file', fsPath: join(root, file) }, isDirty: true };
    editor.workspace.textDocuments.push(dirty);
    await send({ type: 'send', text: 'Цена' });
    expect(state.blocked).toEqual([file]);
    expect(state.busy).toBe(false);
    expect(posts).toHaveLength(0);
    dirty.isDirty = false;
    editor.workspace.onDidSaveTextDocument.mock.calls[0]![0]();
    expect(state.blocked).toBeUndefined();
    expect(posts).toHaveLength(0);
    await send({ type: 'send', text: 'Цена' });
    expect(state.apply).toBe(true);
    expect(contents()).toBe('initial');
  });

  it('явное чтение с диска не разрешает запись поверх несохранённого буфера', async () => {
    await send({ type: 'mode', mode: 'plan' });
    editor.workspace.textDocuments.push({
      uri: { scheme: 'file', fsPath: join(root, file) },
      isDirty: true,
    });
    await send({ type: 'send', text: 'Цена' });
    await send({ type: 'send', text: 'Цена', disk: true });
    expect(posts).toHaveLength(1);
    expect(state.apply).toBe(true);
    await send({ type: 'apply', id: state.proposalId });
    expect(state.feedback).toContain('несохранённые');
    expect(contents()).toBe('initial');
  });

  it('показывает события до done, сохраняет черновик при остановке и не выполняет его', async () => {
    holdPlan = true;
    await send({ type: 'mode', mode: 'plan' });
    const request = send({ type: 'send', text: 'Цена' });
    try {
      await vi.waitFor(() => expect(state.entries.at(-1)?.content).toContain('Черновик'));
      expect(state.busy).toBe(true);
      expect(state.apply).toBe(false);
      expect(state.entries.at(-1)?.content).toContain('Расчёт суммы');
      expect(state.entries.at(-1)?.progress).toMatchObject({
        stage: 'Составление плана',
        stages: ['Выбираю файлы', 'Готовлю шаги'],
        steps: 1,
        outcome: 'running',
        selection: { edit: [file], read: ['config.js'], create: ['next.js'], missing: ['lost.js'] },
        files: [{ path: file, chars: 300, detail: 'все фрагменты · для правки' }],
      });
    } finally {
      await send({ type: 'stop' });
      await request;
    }
    expect(state.entries.at(-2)?.progress?.outcome).toBe('stopped');
    expect(state.busy).toBe(false);
    expect(state.proposalId).toBeUndefined();
  });

  it('отклоняет план без записи и игнорирует нажатия от прежнего плана', async () => {
    await send({ type: 'mode', mode: 'plan' });
    await send({ type: 'send', text: 'Цена' });
    const id = state.proposalId;
    expect(id).toBeTruthy();
    expect(state.entries.at(-1)?.progress?.outcome).toBe('done');
    expect(state.entries.at(-1)?.progress?.stages.at(-1)).toBe('Сравниваю');
    await send({ type: 'reject', id });
    expect(state.apply).toBe(false);
    expect(state.files).toEqual([]);
    expect(error()).toContain('отклонён');
    await send({ type: 'send', text: 'Ещё раз' });
    expect(posts.at(-1)?.context).toContain('отклонил');
    await send({ type: 'apply', id });
    expect(editor.window.showWarningMessage).not.toHaveBeenCalled();
    expect(contents()).toBe('initial');
  });

  it.each([false, true])(
    'предупреждает о состоянии Git, пересечение с целью %s',
    async (overlap) => {
      execFileSync('git', ['init', '--quiet'], { cwd: root, windowsHide: true });
      if (overlap) execFileSync('git', ['add', '--', file], { cwd: root, windowsHide: true });
      else writeFileSync(join(root, '.gitignore'), file + '\n');
      await send({ type: 'mode', mode: 'plan' });
      await send({ type: 'send', text: 'Цена' });
      const modal = overlap ? editor.window.showErrorMessage : editor.window.showWarningMessage;
      modal.mockResolvedValueOnce(undefined);
      await send({ type: 'apply', id: state.proposalId });
      expect(state.warning?.level).toBe(overlap ? 'danger' : 'warning');
      expect(state.warning?.detail).toContain('коммит');
      expect(state.warning?.detail).toContain(overlap ? file : 'package.json');
      expect(modal).toHaveBeenCalledWith(
        state.warning?.title,
        expect.objectContaining({ modal: true }),
        overlap ? 'Всё равно применить' : 'Применить',
      );
      expect(contents()).toBe('initial');
      expect(state.apply).toBe(true);
    },
  );

  it('повторно сверяет Git после подтверждения и останавливается при новом пересечении', async () => {
    const options = { cwd: root, windowsHide: true };
    execFileSync('git', ['init', '--quiet'], options);
    writeFileSync(join(root, '.gitignore'), file + '\n');
    await send({ type: 'mode', mode: 'plan' });
    await send({ type: 'send', text: 'Цена' });
    editor.window.showWarningMessage.mockImplementationOnce(() => {
      execFileSync('git', ['add', '-f', '--', file], options);
      return 'Применить';
    });
    await send({ type: 'apply', id: state.proposalId });
    expect(state.warning?.level).toBe('danger');
    expect(editor.window.showErrorMessage).toHaveBeenCalledWith(
      expect.stringContaining('Состояние Git изменилось'),
    );
    expect(contents()).toBe('initial');
    expect(editor.window.withProgress).not.toHaveBeenCalled();
  });

  it('разделяет режимы, проверяет diff, применяет, проверяет, публикует и исправляет на актуальном файле', async () => {
    await send({ type: 'send', text: 'Зачем здесь цена?' });
    expect(error()).toBe('Итог\n\nИсточники\nprice.js');
    await send({ type: 'mode', mode: 'plan' });
    await send({ type: 'send', text: 'Измени цену' });
    expect(posts[1]).toEqual({ task: 'Измени цену' });
    expect(state.files).toEqual([file]);
    expect(contents()).toBe('initial');
    await send({ type: 'diff', index: 0 });
    expect(editor.commands.executeCommand.mock.calls[0]?.[0]).toBe('vscode.diff');
    await send({ type: 'apply', id: state.proposalId });
    expect(contents()).toBe('wrong');
    expect(state.apply).toBe(false);
    expect(state.feedback).toContain('Wrong total');
    expect(state.feedback).not.toContain('do-not-send');
    expect(state.feedback).toContain('typecheck · успешно');
    expect(state.stale).toBe(false);
    expect(reloaded).toBe(1);
    expect(readFileSync(join(root, 'args.txt'), 'utf8')).toBe(
      'generate --dir . --mode full --node-graph',
    );
    expect(posts).toHaveLength(2);
    await send({ type: 'send', text: 'Исправь тест', feedback: 'Wrong total' });
    expect(posts[2]?.task).toBe('Исправь тест');
    expect(posts[2]?.context).toContain('Измени цену');
    expect(posts[2]?.context).toContain('Wrong total');
    expect(posts[2]?.context).not.toContain('API_KEY');
    await send({ type: 'apply', id: state.proposalId });
    expect(contents()).toBe('fixed');
    expect(state.feedback).toContain('npm run test · успешно');
    expect(reloaded).toBe(2);
    await send({ type: 'mode', mode: 'wiki' });
    await send({ type: 'send', text: 'Что ещё?' });
    expect(posts[3]?.history).toEqual([
      { role: 'user', content: 'Зачем здесь цена?' },
      { role: 'assistant', content: 'Итог\n\nИсточники\nprice.js' },
    ]);
  }, 25000);

  it('при конфликте останавливается до записи и выполнения команд', async () => {
    await send({ type: 'mode', mode: 'plan' });
    await send({ type: 'send', text: 'Измени цену' });
    writeFileSync(join(root, file), 'ручное изменение');
    await send({ type: 'apply', id: state.proposalId });
    expect(contents()).toBe('ручное изменение');
    expect(state.feedback).toContain('конфликт');
    expect(editor.window.showQuickPick).not.toHaveBeenCalled();
  });

  it('сохраняет предупреждение при отказе и не выдаёт старое поколение или чужой хеш за обновление', async () => {
    await send({ type: 'mode', mode: 'plan' });
    await send({ type: 'send', text: 'Измени цену' });
    editor.window.showQuickPick.mockResolvedValueOnce(undefined);
    await send({ type: 'apply', id: state.proposalId });
    expect(state.stale).toBe(true);
    editor.window.showWarningMessage.mockResolvedValueOnce(undefined);
    await send({ type: 'send', text: 'Продолжай' });
    expect(posts).toHaveLength(1);
    const rag = new RagClient(address, root);
    const signal = new AbortController().signal;
    const old = await rag.publication(signal);
    await expect(rag.reload(old, [file], signal)).rejects.toThrow('Нет новой');
    version = '2';
    await expect(rag.reload(old, [file], signal)).rejects.toThrow('не подтверждает');
    expect(reloaded).toBe(0);
    expect(state.stale).toBe(true);
  });

  it('не отправляет запросы в чужую галактику или из недоверенной папки', async () => {
    wrongRoot = true;
    await send({ type: 'send', text: 'Вопрос' });
    expect(error()).toContain('не совпадает');
    editor.workspace.isTrusted = false;
    await send({ type: 'check' });
    expect(error()).toContain('доверенной');
    expect(posts).toHaveLength(0);
    for (const url of [
      'https://example.com',
      'file:///a',
      'http://user@localhost:4455',
      'http://localhost:4455/plan',
    ])
      expect(() => localOrigin(url)).toThrow();
  });

  it('находит скрипты монорепозитория и запускает Vitest без режима наблюдения', () => {
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ scripts: { tsc: 'lerna run tsc', vitest: 'vitest' } }),
    );
    const checks = checksFor(root, []);
    expect(checks.map((c) => c.label)).toEqual(['npm run tsc', 'npm run vitest']);
    expect(checks[1]?.args.slice(-4)).toEqual(['run', 'vitest', '--', 'run']);
  });

  it('не запускает команду, подменённую при подтверждении', async () => {
    await send({ type: 'mode', mode: 'plan' });
    editor.window.showWarningMessage.mockImplementationOnce(() => {
      writeFileSync(
        join(root, 'package.json'),
        JSON.stringify({ scripts: { test: 'node generate.cjs' } }),
      );
      return 'Запустить';
    });
    await send({ type: 'check' });
    expect(error()).toContain('Команда изменилась');
    expect(existsSync(join(root, 'args.txt'))).toBe(false);
  });

  it('убирает прежний план, если уточнение не получено', async () => {
    await send({ type: 'mode', mode: 'plan' });
    await send({ type: 'send', text: 'Исправь цену' });
    expect(state.apply).toBe(true);
    wrongRoot = true;
    await send({ type: 'send', text: 'Уточни' });
    expect(state.apply).toBe(false);
    expect(state.files).toEqual([]);
  });

  it('не считает обрыв SSE готовым ответом', async () => {
    incomplete = true;
    await send({ type: 'send', text: 'Вопрос' });
    expect(error()).toContain('оборвался');
  });

  it('останавливает запущенный процесс и ограничивает размер вывода', async () => {
    const abort = new AbortController();
    const items = checksFor(root, [
      {
        label: 'Запуск',
        command: process.execPath,
        args: ['-e', "console.log('ready'); setInterval(()=>{}, 500)"],
      },
    ]);
    const timer = setTimeout(() => abort.abort(), 3500);
    const result = await runCheck(root, items.at(-1)!, abort.signal, () => abort.abort());
    clearTimeout(timer);
    expect(result.stopped).toBe(true);
    expect(result.log).toContain('ready');
    expect(diagnostic('a'.repeat(8000) + ' PASSWORD=private')).toHaveLength(6000);
  }, 8000);
});
describe('Синхронизация редактора с RAG', () => {
  beforeEach(async () => {
    target = {
      universe: 'shop',
      galaxyName: 'касса',
      projectId: 'db',
      rootId: await workspaceRootId(root),
    };
    world = true;
  });
  const conversation = (): SharedChat => ({
    id: 'shared',
    title: 'Оплата',
    pinned: false,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    draft: '',
    mode: 'ask',
    world: { scope: 'all' },
    messages: [
      { role: 'user', content: 'Какая цена?' },
      { role: 'assistant', content: '120', sources: ['касса:price.js'] },
    ],
  });
  it('показывает историю из браузера, продолжает её, синхронизирует закрепление и удаление', async () => {
    change = { id: 'shared', revision: 4, chat: conversation() };
    await send({ type: 'ready' });
    expect(state.galaxy).toBe('касса');
    expect(state.chats[0]?.title).toBe('Оплата');
    await send({ type: 'open', id: 'shared' });
    expect(state.entries[1]?.content).toContain('касса:price.js');
    await send({ type: 'send', text: 'Почему?' });
    expect(posts[0]).toMatchObject({
      scope: 'all',
      history: [
        { role: 'user', content: 'Какая цена?' },
        { role: 'assistant', content: expect.stringContaining('120') },
      ],
    });
    expect(change.chat?.messages).toHaveLength(4);
    expect(change.chat?.messages[3]).toMatchObject({
      role: 'assistant',
      content: 'Итог',
      sources: ['price.js'],
      streaming: false,
    });
    await send({ type: 'pin', id: 'shared' });
    expect(change.chat?.pinned).toBe(true);
    await send({ type: 'delete', id: 'shared' });
    expect(change.chat).toBeNull();
    expect(state.active).toBeUndefined();
  });

  it('сбрасывает список и активный разговор при смене истории на прежнем порту', async () => {
    change = { id: 'shared', revision: 4, chat: conversation() };
    await send({ type: 'ready' });
    await send({ type: 'open', id: 'shared' });
    expect(state.active).toBe('shared');
    chatScope = 'other-scope';
    await send({ type: 'ready' });
    expect(state.active).toBeUndefined();
    expect(state.entries).toHaveLength(0);
    expect(posts).toHaveLength(0);
  });

  it('отбрасывает прежний разбор при смене исходников и сохраняет метрики в общей истории', async () => {
    const usage = {
      calls: 4,
      pages: 1,
      chars: 144,
      rounds: 2,
      elapsedMs: 789,
      tokenCeiling: 23456,
      sourceChecks: [{ path: file, status: 'current', reread: true, changedDuring: true }],
    };
    wikiEvents = [
      { type: 'stage', note: 'Проверяю цены' },
      { type: 'delta', text: 'Старый ответ' },
      { type: 'answer-summary', summary: 'Старая сводка' },
      { type: 'section-done', index: 0, title: 'Старый раздел', summary: '', body: '120' },
      { type: 'answer-reset' },
      { type: 'delta', text: 'Теперь 130' },
      { type: 'done', sources: [file], usage },
    ];
    change = { id: 'shared', revision: 2, chat: conversation() };
    await send({ type: 'ready' });
    await send({ type: 'open', id: 'shared' });
    await send({ type: 'send', text: 'Проверь цену' });
    const reply = change.chat?.messages.at(-1);
    expect(reply?.content).toBe('Теперь 130');
    expect(reply?.summary).toBeFalsy();
    expect(reply?.sections).toBeUndefined();
    expect(reply?.process?.usage).toEqual(usage);
    expect(reply?.process?.lines).toContainEqual(
      expect.objectContaining({ note: 'Проверяю цены' }),
    );
    expect(state.entries.at(-1)?.content).toBe('Теперь 130\n\nИсточники\nprice.js');
  });

  it('показывает поток соседнего окна, не допускает конкурирующую отправку и потерю изменений', async () => {
    change = { id: 'shared', revision: 1, chat: conversation() };
    change.chat!.messages[1]!.streaming = true;
    await send({ type: 'ready' });
    await send({ type: 'open', id: 'shared' });
    expect(state.remote).toBe(true);
    await send({ type: 'send', text: 'Рано' });
    expect(posts).toHaveLength(0);
    change = { id: 'shared', revision: 2, chat: conversation() };
    await send({ type: 'ready' });
    expect(state.remote).toBe(false);
    change = { id: 'shared', revision: 3, chat: null };
    await send({ type: 'send', text: 'Поздно' });
    expect(posts).toHaveLength(0);
    expect(error()).toContain('Чат уже изменён');
    await send({ type: 'ready' });
    expect(state.active).toBeUndefined();
  });

  it('публикует черновик плана в ходе работы и закрывает поток при остановке', async () => {
    holdPlan = true;
    await send({ type: 'ready' });
    await send({ type: 'mode', mode: 'plan' });
    const request = send({ type: 'send', text: 'Исправить цену' });
    try {
      await vi.waitFor(() => expect(change?.chat?.messages.at(-1)?.content).toContain('Черновик'), {
        timeout: 4000,
      });
      expect(change?.chat?.messages.at(-1)).toMatchObject({
        streaming: true,
        process: { working: true },
      });
    } finally {
      await send({ type: 'stop' });
      await request;
    }
    expect(change?.chat?.messages.at(-1)).toMatchObject({
      streaming: false,
      process: { working: false },
      error: 'Остановлено.',
    });
  });

  it('сохраняет оба плана, открывает и применяет только локальный и передаёт все цели при уточнении', async () => {
    await send({ type: 'ready' });
    await send({ type: 'mode', mode: 'plan' });
    await send({ type: 'send', text: 'Исправить цену везде' });
    expect(posts[0]).toMatchObject({ scope: 'all' });
    expect(posts[0]?.targetGalaxy).toBeUndefined();
    expect(change?.chat?.messages.at(-1)?.plans).toHaveLength(2);
    expect(state.files).toEqual(['price.js']);
    expect(state.entries.at(-1)?.content).toContain('склад');
    const id = state.active;
    await send({ type: 'clear' });
    await send({ type: 'open', id });
    expect(state.files).toEqual(['price.js']);
    await send({ type: 'send', text: 'Добавить скидку' });
    expect(posts[1]?.targets).toHaveLength(2);
    expect(state.apply).toBe(true);
    editor.window.showQuickPick.mockResolvedValueOnce(undefined);
    await send({ type: 'apply', id: state.proposalId });
    expect(requestedPlan?.searchParams.get('galaxyName')).toBe('касса');
    expect(contents()).toBe('wrong');
  });
});
