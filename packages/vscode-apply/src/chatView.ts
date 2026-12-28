import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { basename, relative } from 'node:path';
import { assertNoLinks, assertSameTarget, resolveInside, workspaceRootId } from '@cognidoc/apply';
import * as vscode from 'vscode';
import { localProposal, reviewContext, targetsOf, textOf } from './chatPayload';
import {
  chatMode,
  live,
  HistoryChanged,
  RemoteHistory,
  type Row,
  type Mode,
  type Scope,
  type SharedTurn,
} from './chatSync';
import { historyText, nextQuestion, type AnswerVerification } from './chatVerification';
import {
  checksFor,
  checkSummary,
  commandText,
  generator,
  runCheck,
  type CheckResult,
} from './checks';
import { describeGit } from './gitReview';
import { startProgress, type PlanProgress } from './planProgress';
import { PlanProvider, type Review } from './planProvider';
import { RagClient, type Continuation, type Proposal, type Turn, type WikiRun } from './ragClient';

type Entry = {
  role: Turn['role'] | 'info' | 'error';
  content: string;
  trace?: string[];
  verification?: AnswerVerification;
  review?: ReturnType<typeof reviewContext>;
  actions?: { id: string; canRate: boolean; helped?: boolean; open: string[] };
  progress?: PlanProgress;
};

function answerActions(questions?: SharedTurn['questions'], canRate = false) {
  const open = Array.isArray(questions?.items)
    ? questions.items.flatMap((item) =>
        item?.status === 'open' && typeof item.text === 'string' ? [item.text] : [],
      )
    : [];
  return { id: randomBytes(16).toString('hex'), canRate, open };
}

function historyOf(entries: Entry[]): Turn[] {
  return entries
    .flatMap(({ role, content, verification }): Turn[] => {
      if (role === 'user') return [{ role, content }];
      if (role !== 'assistant') return [];
      const text = historyText(content, verification);
      return text ? [{ role, content: text }] : [];
    })
    .slice(-10);
}
type Session = {
  wiki: Entry[];
  plan: Entry[];
  history: Turn[];
  proposal?: Proposal;
  goal?: string;
  previous?: string;
  feedback?: string;
  blocked?: string[];
  warning?: { level: string; title: string; detail: string };
};
function fresh(): Session {
  return { wiki: [], plan: [], history: [] };
}

function configuration(root: string) {
  const folder = vscode.workspace.workspaceFolders?.find(
    (item) => item.uri.scheme === 'file' && !relative(root, item.uri.fsPath),
  );
  if (!vscode.workspace.isTrusted || !folder)
    throw new Error('Откройте локальную папку в доверенной рабочей области.');
  return vscode.workspace.getConfiguration('cognidocApply', folder.uri);
}

function clientFor(root: string) {
  return new RagClient(configuration(root).get('serverUrl', 'http://localhost:4455'), root);
}

function unsaved(root: string) {
  return vscode.workspace.textDocuments
    .filter(
      (doc) =>
        doc.isDirty &&
        doc.uri.scheme === 'file' &&
        vscode.workspace.getWorkspaceFolder(doc.uri)?.uri.fsPath === root,
    )
    .map((doc) => relative(root, doc.uri.fsPath));
}

function cleanEditors(root: string) {
  configuration(root);
  if (unsaved(root).length)
    throw new Error('Сохраните изменения в редакторе. Cognidoc проверяет файлы на диске.');
}

export class ChatView implements vscode.WebviewViewProvider, vscode.Disposable {
  private view?: vscode.WebviewView;
  private root?: string;
  private mode: Mode = 'wiki';
  private session = fresh();
  private revision = 0;
  private current?: AbortController;
  private status = '';
  private cancellable = true;
  private readonly snapshots = new Map<string, string>();
  // Токен управления не передаётся ни в webview, ни в общую историю.
  private readonly runs = new WeakMap<Entry, WikiRun>();
  private readonly output = vscode.window.createOutputChannel('Cognidoc · Проверки');
  private readonly diffs = vscode.workspace.registerTextDocumentContentProvider(
    'cognidoc-preview',
    {
      provideTextDocumentContent: (uri) => this.snapshots.get(uri.toString()) ?? '',
    },
  );

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly plans: PlanProvider,
  ) {
    this.root = ChatView.onlyRoot();
    this.plans.isChecking = () => !!this.current;
    this.plans.onReview = (result) => this.reviewed(result);
    this.plans.onGitReview = (id, warning) => {
      if (this.session.proposal?.link.id !== id) return;
      this.session.warning = warning && {
        level: warning.level,
        title: warning.title,
        detail: describeGit(warning),
      };
      this.status = 'Ожидаю вашего подтверждения в VS Code';
      this.publish();
    };
    const checkSaved = () => {
      if (!this.root || !this.session.blocked) return;
      const files = unsaved(this.root);
      if (
        files.length === this.session.blocked.length &&
        files.every((file, i) => file === this.session.blocked?.[i])
      )
        return;
      this.session.blocked = files.length ? files : undefined;
      this.publish();
    };
    context.subscriptions.push(
      vscode.workspace.onDidSaveTextDocument(checkSaved),
      vscode.workspace.onDidChangeTextDocument(checkSaved),
      vscode.workspace.onDidCloseTextDocument(checkSaved),
      vscode.workspace.onDidChangeWorkspaceFolders(() => this.reset(ChatView.onlyRoot())),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('cognidocApply.serverUrl')) this.reset(this.root);
      }),
    );
  }

  private static onlyRoot() {
    const folders = vscode.workspace.workspaceFolders?.filter((f) => f.uri.scheme === 'file');
    return folders?.length === 1 ? folders[0]?.uri.fsPath : undefined;
  }

  private synced?: RemoteHistory;
  private active: Partial<Record<Mode, Row>> = {};
  private lastSync?: AbortController;
  private timer?: ReturnType<typeof setInterval>;
  private syncIssue = '';
  private scope: Scope = 'all';

  private clearHistory() {
    this.lastSync?.abort();
    this.synced = undefined;
    this.active = {};
    this.syncIssue = '';
    this.scope = 'all';
  }

  private select(mode: Mode, row?: Row) {
    const chat = row?.chat;
    const entries: Entry[] =
      chat?.messages.map((turn) => ({
        role: turn.role,
        content: textOf(turn),
        verification: turn.verification,
        review: reviewContext(turn),
        actions:
          mode === 'wiki' && turn.role === 'assistant' && !turn.streaming && !turn.error
            ? answerActions(turn.questions)
            : undefined,
        trace: Array.isArray(turn.process?.lines)
          ? turn.process.lines.flatMap((line) =>
              typeof line?.note === 'string' ? [line.note] : [],
            )
          : undefined,
      })) ?? [];
    const last = chat?.messages.at(-1);
    if (last?.streaming && !live(chat))
      entries.push({ role: 'info', content: 'Ответ прервался. Можно продолжить разговор.' });
    this.active[mode] = chat ? row : undefined;
    this.session[mode] = entries;
    if (mode === 'wiki') this.session.history = historyOf(entries);
    else {
      this.session.goal = chat?.messages.find((m) => m.role === 'user')?.content;
      this.session.previous = last?.role === 'assistant' ? textOf(last) : undefined;
      this.session.proposal = undefined;
      this.session.warning = this.session.blocked = this.session.feedback = undefined;
      this.snapshots.clear();
      if (last && this.synced)
        this.session.proposal = localProposal(last, this.synced.binding, this.synced.origin);
    }
  }

  private async connect(client: RagClient, signal: AbortSignal) {
    const binding = await client.identify(signal);
    signal.throwIfAborted();
    if (this.synced) {
      assertSameTarget(this.synced.binding.target, binding.target);
      if (
        !binding.chats ||
        binding.world !== this.synced.binding.world ||
        this.synced.origin !== client.origin
      )
        throw new Error('Сменился сервер истории. Выберите папку повторно.');
    }
    if (!binding.chats) return;
    if (this.synced) return this.synced;
    const scopeId = await client.chatScope(signal);
    signal.throwIfAborted();
    const rootId = await workspaceRootId(client.root);
    signal.throwIfAborted();
    return (this.synced = new RemoteHistory(client.origin, binding, scopeId, rootId));
  }

  private async sync() {
    if (
      !this.root ||
      !this.view ||
      this.view.visible === false ||
      this.current ||
      this.plans.busy ||
      this.lastSync
    )
      return;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 12000);
    this.lastSync = controller;
    try {
      // Область проверяет сам /api/chats. Не парсим заново документацию при каждом опросе.
      const history = this.synced?.scopeId
        ? this.synced
        : await this.connect(clientFor(this.root), controller.signal);
      if (!history) return;
      const changed = await history.poll(controller.signal);
      if (controller.signal.aborted || history !== this.synced || this.current) return;
      let render = changed || !!this.syncIssue;
      this.syncIssue = '';
      for (const mode of ['wiki', 'plan'] as const) {
        const selected = this.active[mode];
        if (!selected) continue;
        const row = history.rows.get(selected.id);
        if (row && row.revision !== selected.revision) {
          this.select(mode, row);
          if (!row.chat) this.syncIssue = 'Чат удалён в другом окне.';
          render = true;
        }
        if (row?.chat?.messages.at(-1)?.streaming) render = true;
      }
      if (render || history.rows.size === 0) this.publish();
    } catch (error) {
      if (!controller.signal.aborted) {
        if (error instanceof HistoryChanged) this.reset(this.root);
        this.syncIssue =
          'Синхронизация · ' + (error instanceof Error ? error.message : String(error));
        this.publish();
      }
    } finally {
      clearTimeout(timeout);
      if (this.lastSync === controller) this.lastSync = undefined;
    }
  }

  private reset(root?: string) {
    this.clearHistory();
    this.current?.abort();
    this.revision++;
    this.root = root;
    this.session = fresh();
    this.snapshots.clear();
    this.publish();
  }

  dispose() {
    clearInterval(this.timer);
    this.clearHistory();
    this.current?.abort();
    this.output.dispose();
    this.diffs.dispose();
  }

  resolveWebviewView(view: vscode.WebviewView) {
    this.view = view;
    const media = vscode.Uri.joinPath(this.context.extensionUri, 'media');
    const web = view.webview;
    web.options = { enableScripts: true, localResourceRoots: [media] };
    const listener = web.onDidReceiveMessage((msg) => this.receive(msg));
    view.onDidDispose(() => {
      listener.dispose();
      if (this.view === view) {
        this.view = undefined;
        clearInterval(this.timer);
        this.lastSync?.abort();
        this.current?.abort();
      }
    });
    web.html = readFileSync(vscode.Uri.joinPath(media, 'chat.html').fsPath, 'utf8')
      .replaceAll('{{nonce}}', randomBytes(18).toString('hex'))
      .replaceAll('{{source}}', web.cspSource)
      .replaceAll('{{media}}', web.asWebviewUri(media).toString());
  }

  private pending(root: string) {
    return this.context.workspaceState.get<string[]>('pending:' + root);
  }

  private publish() {
    const chat = this.active[this.mode]?.chat;
    const plan = this.mode === 'plan' ? this.session.proposal : undefined;
    void this.view?.webview.postMessage({
      type: 'state',
      synced: !!this.synced,
      syncIssue: this.syncIssue,
      remote: live(chat),
      galaxy: this.synced?.binding.world ? this.synced.binding.target?.galaxyName : undefined,
      scope: chat?.world?.scope ?? this.scope,
      active: chat?.id,
      draft: chat?.draft,
      pinned: chat?.pinned,
      chats: this.synced
        ?.list(this.mode)
        .map((c) => ({ id: c.id, title: c.title, pinned: c.pinned, live: live(c), mode: c.mode })),
      mode: this.mode,
      folder: this.root && basename(this.root),
      multi: !ChatView.onlyRoot(),
      revision: this.revision,
      entries: this.session[this.mode],
      busy: !!this.current,
      status: this.status,
      cancellable: this.cancellable,
      stale: this.root && !!this.pending(this.root),
      files: plan?.diffs.map((item) => item.path) ?? [],
      proposalId: plan?.link.id,
      warning: plan && this.session.warning,
      blocked: this.mode === 'plan' ? this.session.blocked : undefined,
      apply: !!plan?.operations,
      feedback: this.mode === 'plan' ? this.session.feedback : undefined,
    });
  }

  private note(content: string, role: 'info' | 'error' = 'info') {
    this.session[this.mode].push({ role, content });
    this.publish();
  }

  /** Координаты берём из активного отчёта. Внешняя галактика может содержать одноимённый файл. */
  private async openEvidence(msg: Record<string, unknown>) {
    const root = this.root;
    if (
      !root ||
      this.mode !== 'wiki' ||
      msg.revision !== this.revision ||
      msg.active !== this.active.wiki?.chat?.id ||
      typeof msg.index !== 'number' ||
      !Number.isSafeInteger(msg.index)
    )
      return;
    const entry = this.session.wiki[msg.index];
    const report = entry?.verification;
    if (entry?.role !== 'assistant' || !report) return;
    const fragments = [
      ...(report.basis ?? []),
      ...[...report.confirmed, ...report.refuted].flatMap((item) => [
        item,
        ...(item.additional ?? []),
      ]),
    ];
    const item = fragments.find((f) => f.path === msg.path && f.fromLine === msg.line);
    if (!item) return;
    let path = item.path;
    const binding = this.synced?.binding;
    if (binding?.world) {
      const prefix = binding.target?.galaxyName + ':';
      if (!binding.target || !path.startsWith(prefix)) return;
      path = path.slice(prefix.length);
    }
    try {
      configuration(root);
      const file = resolveInside(root, path);
      await assertNoLinks(root, file);
      if (this.root !== root || this.session.wiki[msg.index] !== entry) return;
      configuration(root);
      const line = item.fromLine - 1;
      await vscode.window.showTextDocument(vscode.Uri.file(file), {
        preview: true,
        selection: new vscode.Range(line, 0, line, 0),
      });
    } catch {
      void vscode.window.showWarningMessage('Не удалось открыть источник в текущей папке.');
    }
  }

  private async receive(msg: Record<string, unknown>) {
    if (!msg || typeof msg.type !== 'string') return;
    if (msg.type === 'ready') {
      this.publish();
      clearInterval(this.timer);
      this.timer = setInterval(() => void this.sync(), 2500);
      return this.sync();
    }
    if (msg.type === 'stop' && this.cancellable) return this.current?.abort();
    if (this.current) return;
    if (msg.type === 'openEvidence') return this.openEvidence(msg);
    if (this.plans.busy)
      return this.note('Сейчас открыт план для применения. Завершите его проверку в VS Code.');
    if (msg.type === 'mode' && (msg.mode === 'wiki' || msg.mode === 'plan')) {
      this.mode = msg.mode;
      return this.publish();
    }
    if (msg.type === 'open') {
      const row = typeof msg.id === 'string' ? this.synced?.rows.get(msg.id) : undefined;
      if (row?.chat && chatMode(row.chat) === this.mode) {
        try {
          this.select(this.mode, row);
          this.publish();
        } catch (e) {
          this.note(String(e), 'error');
        }
      }
      return;
    }
    if (msg.type === 'scope' && !this.active[this.mode] && this.synced?.binding.world) {
      this.scope =
        msg.value === 'local' ? { galaxyName: this.synced.binding.target!.galaxyName } : 'all';
      return this.publish();
    }
    if (msg.type === 'clear') {
      this.select(this.mode);
      return this.publish();
    }
    if (
      live(this.active[this.mode]?.chat) &&
      ['pin', 'delete', 'send', 'apply', 'reject', 'helped', 'continue'].includes(msg.type)
    )
      return this.note('Дождитесь окончания ответа в другом окне.');
    if (
      msg.type === 'reject' &&
      this.mode === 'plan' &&
      this.session.proposal &&
      msg.id === this.session.proposal.link.id
    ) {
      this.session.previous =
        'Пользователь отклонил план. Изменения не применены.\n' +
        this.session.proposal.link.summary;
      this.session.proposal = undefined;
      this.session.warning = undefined;
      this.snapshots.clear();
      this.note('План отклонён. Файлы не изменены.');
      return;
    }
    if (
      ![
        'pin',
        'delete',
        'folder',
        'send',
        'check',
        'docs',
        'apply',
        'diff',
        'helped',
        'continue',
      ].includes(msg.type)
    )
      return;
    this.lastSync?.abort();
    const controller = new AbortController();
    const { signal } = controller;
    this.current = controller;
    this.cancellable = msg.type !== 'apply';
    this.status = 'Подготовка…';
    this.publish();
    try {
      const root =
        msg.type === 'folder' || !this.root ? await PlanProvider.chooseProjectDir() : this.root;
      signal.throwIfAborted();
      if (!root) return;
      configuration(root);
      if (this.root !== root) {
        this.clearHistory();
        this.revision++;
        this.root = root;
        this.session = fresh();
        this.snapshots.clear();
      }
      if (msg.type === 'folder') return;
      if (msg.type === 'pin' || msg.type === 'delete') {
        const row = this.active[this.mode];
        if (!row?.chat || row.id !== msg.id) return;
        const remove = msg.type === 'delete';
        if (
          remove &&
          (await vscode.window.showWarningMessage(
            'Удалить чат «' + row.chat.title + '» из RAG во всех окнах?',
            { modal: true },
            'Удалить',
          )) !== 'Удалить'
        )
          return;
        const history = await this.connect(clientFor(root), signal);
        if (!history) return;
        const next = await history.save(
          { ...row, chat: { ...row.chat, pinned: !row.chat.pinned } },
          remove,
        );
        if (!signal.aborted) {
          if (remove) this.select(this.mode);
          else this.active[this.mode] = next;
        }
        return;
      }
      if (msg.type === 'helped' || msg.type === 'continue') {
        if (this.mode !== 'wiki' || typeof msg.id !== 'string') return;
        const index = this.session.wiki.findIndex((entry) => entry.actions?.id === msg.id);
        const reply = this.session.wiki[index];
        if (!reply?.actions || reply.role !== 'assistant') return;
        const parent = this.runs.get(reply);
        if (msg.type === 'helped') {
          if (!parent || reply.actions.helped) return;
          this.status = 'Сохраняю оценку…';
          await clientFor(root).helped(parent, signal);
          reply.actions.helped = true;
          return;
        }
        const topic = this.session.wiki[index - 1];
        if (topic?.role !== 'user') return;
        const question = nextQuestion(topic.content, reply.verification, reply.actions.open);
        await this.send(root, question, '', signal, false, {
          parent,
          read: reply.verification?.details?.read,
        });
      } else if (msg.type === 'send' && typeof msg.text === 'string' && msg.text.trim()) {
        await this.send(
          root,
          msg.text.trim(),
          typeof msg.feedback === 'string' ? msg.feedback : '',
          signal,
          msg.disk === true,
        );
      } else if (msg.type === 'docs') await this.updateDocs(root, signal);
      else if (this.mode === 'plan') {
        const proposal = this.session.proposal;
        if (msg.type === 'check') await this.check(root, signal);
        if (msg.type === 'diff' && proposal && typeof msg.index === 'number')
          await this.diff(proposal, msg.index);
        if (msg.type === 'apply' && proposal?.operations && msg.id === proposal.link.id) {
          const client = clientFor(root);
          if (new URL(proposal.link.url).origin !== client.origin)
            throw new Error('Адрес RAG изменился. Пересоставьте план.');
          const confirmed = await client.verifyPlan(signal, proposal.link);
          signal.throwIfAborted();
          this.session.warning = undefined;
          this.status = 'Проверяю версии файлов и состояние Git…';
          this.publish();
          await this.plans.applyPlan(confirmed, root);
          if (this.session.proposal !== proposal && this.pending(root) && !signal.aborted) {
            this.cancellable = true;
            await this.check(root, signal);
          }
        }
      }
    } catch (error) {
      this.note(
        signal.aborted
          ? 'Остановлено. Уже сохранённые изменения остались на диске.'
          : error instanceof Error
            ? error.message
            : String(error),
        signal.aborted ? 'info' : 'error',
      );
    } finally {
      this.current = undefined;
      if (msg.type === 'folder') void this.sync();
      this.status = '';
      this.publish();
    }
  }

  private async send(
    root: string,
    text: string,
    feedback: string,
    signal: AbortSignal,
    disk: boolean,
    continuation?: Continuation,
  ) {
    const { mode, session } = this;
    if (text.length > 120000) throw new Error('Сократите запрос до 120 000 знаков.');
    if (mode === 'plan') {
      // Кнопки старого плана не должны предлагаться под новым запросом.
      session.proposal = undefined;
      session.warning = undefined;
      const dirty = unsaved(root);
      if (dirty.length && (!disk || dirty.some((file) => !session.blocked?.includes(file)))) {
        session.blocked = dirty;
        return;
      }
      session.blocked = undefined;
    }
    const client = clientFor(root);
    if (this.pending(root)) {
      const choice = await vscode.window.showWarningMessage(
        'После правки документация не проверена.',
        {
          modal: true,
          detail:
            'RAG может использовать устаревшие сведения. Для обновления доступна генерация с публикацией.',
        },
        'Обновить перед запросом',
        'Продолжить без обновления',
      );
      if (choice === 'Обновить перед запросом') {
        if (!(await this.updateDocs(root, signal))) return;
      } else if (choice !== 'Продолжить без обновления') return;
    }
    signal.throwIfAborted();
    const context =
      mode === 'plan'
        ? [
            session.goal && 'Исходная задача\n' + session.goal.slice(0, 2000),
            session.previous?.slice(0, 2200),
            feedback.trim() && 'Проверки и диагностика\n' + feedback.trim().slice(-7600),
          ]
            .filter(Boolean)
            .join('\n\n')
            .slice(0, 12000)
        : '';
    const history = await this.connect(client, signal);
    const selected = this.active[mode];
    const targets = targetsOf(selected?.chat?.messages);
    const stream = await history?.start(selected, mode, text, this.scope, !!continuation);
    if (stream && history && this.synced === history)
      this.active[mode] = history.rows.get(stream.chat.id);
    const user = { role: 'user' as const, content: text };
    const progress = mode === 'plan' ? startProgress() : undefined;
    const reply: Entry & Turn = { role: 'assistant', content: '', progress };
    session[mode].push(user, reply);
    this.status = mode === 'wiki' ? 'Изучаю галактику…' : 'Готовлю план…';
    this.publish();
    let last = 0;
    let result: Awaited<ReturnType<RagClient['ask']>>;
    let issue: string | undefined;
    try {
      signal.throwIfAborted();
      result = await client.ask(
        {
          mode,
          text,
          context: context || undefined,
          history: session.history,
          progress,
          binding: history?.binding,
          shared: stream?.turn,
          continuation,
          world: stream?.chat.world,
          targets: targets.length ? targets : undefined,
          chatMode:
            stream?.chat.mode === 'askShort'
              ? 'short'
              : stream?.chat.mode === 'reasoning'
                ? 'reasoning'
                : 'chat',
        },
        (answer, status, immediate) => {
          stream?.changed();
          const cleared = !answer && !!reply.content;
          reply.content = answer;
          if (status) this.status = status;
          if (immediate || cleared || mode === 'plan' || Date.now() - last > 65) {
            last = Date.now();
            this.publish();
          }
        },
        signal,
      );
      signal.throwIfAborted();
      if (progress) progress.outcome = 'done';
    } catch (error) {
      issue = signal.aborted
        ? 'Остановлено.'
        : error instanceof Error
          ? error.message
          : String(error);
      if (progress) progress.outcome = signal.aborted ? 'stopped' : 'error';
      throw error;
    } finally {
      if (progress) progress.updated = Date.now();
      await stream?.finish(issue);
      if (stream && history && this.synced === history)
        this.active[mode] = history.rows.get(stream.chat.id);
    }
    reply.content = result.answer;
    if (mode === 'wiki') {
      reply.verification = result.verification;
      reply.review = result.review;
      reply.actions = answerActions(result.questions, !!result.run);
      reply.trace = result.trace;
      if (result.run) this.runs.set(reply, result.run);
      session.history = [...session.history, ...historyOf([user, reply])].slice(-10);
    } else {
      session.goal ??= text;
      session.proposal = result.proposal;
      session.previous = 'Предложенный план, ещё не применён\n' + result.answer;
      session.feedback = undefined;
      void this.plans.refresh(true);
    }
    if (!continuation) void this.view?.webview.postMessage({ type: 'sent', mode });
  }

  private async diff(plan: Proposal, index: number) {
    const file = plan.diffs[index];
    if (!file) return;
    const snapshot = (side: string, content: string) => {
      const uri = vscode.Uri.from({
        scheme: 'cognidoc-preview',
        path: '/' + plan.link.id + '/' + index + '/' + side + '/' + basename(file.path),
      });
      this.snapshots.set(uri.toString(), content);
      return uri;
    };
    await vscode.commands.executeCommand(
      'vscode.diff',
      snapshot('before', file.before),
      snapshot('after', file.after),
      'Cognidoc · ' + file.path,
    );
  }

  private reviewed({ plan, projectDir, report, preview }: Review) {
    if (report.applied.length || (!preview && report.failed.some((x) => x.op === 'install'))) {
      const paths = new Set(this.pending(projectDir));
      for (const item of report.applied) if (item.op !== 'install') paths.add(item.target);
      void this.context.workspaceState.update('pending:' + projectDir, [...paths]);
    }
    if (this.root && relative(this.root, projectDir)) return;
    this.root = projectDir;
    const same = this.session.proposal?.link.id === plan.id;
    const lines = [
      ...report.applied.map((item) => '✓ ' + item.target + ' · ' + item.status),
      ...report.failed.map((item) => '× ' + item.target + ' · ' + item.status),
    ].join('\n');
    this.session.plan.push({ role: report.failed.length ? 'error' : 'info', content: lines });
    if (same || !this.session.proposal) {
      this.session.goal ??= plan.summary;
      this.session.previous = [
        'Применены операции · ' + report.applied.map((item) => item.target).join(', '),
        'Не применены · ' + report.failed.map((item) => item.target).join(', '),
        plan.summary,
      ].join('\n');
      this.session.feedback = report.failed.length ? lines : undefined;
      if (report.applied.length) this.session.proposal = undefined;
    }
    this.publish();
    if (!this.current && report.applied.length) {
      void vscode.window
        .showInformationMessage(
          'В Cognidoc доступны проверки и обновление документации.',
          'Открыть чат',
        )
        .then((choice) => {
          if (!choice) return;
          this.mode = 'plan';
          this.publish();
          void vscode.commands.executeCommand('cognidocApply.openChat');
        });
    }
  }

  private static async confirm(root: string, title: string, detail: string) {
    const answer = await vscode.window.showWarningMessage(
      title,
      {
        modal: true,
        detail: root + '\n\n' + detail,
      },
      'Запустить',
    );
    return answer === 'Запустить';
  }

  private async check(root: string, signal: AbortSignal) {
    const commands = () => checksFor(root, configuration(root).get('checks'));
    const candidates = commands();
    this.status = 'Выберите проверки';
    this.publish();
    const actions = candidates.map((item) => ({
      label: item.label,
      detail: commandText(item),
      item,
      picked: false,
    }));
    const docs = {
      label: 'Обновить документацию',
      detail: 'Генерация и публикация в RAG. Возможны расходы на модель.',
      picked: !!this.pending(root),
    };
    const selected = await vscode.window.showQuickPick([...actions, docs], {
      canPickMany: true,
      title: 'Cognidoc · проверки после правок',
      placeHolder: 'Отметьте действия. Команды запуска сервера выполняются последними.',
    });
    if (!selected?.length) return;
    const checks = actions.filter((item) => selected.includes(item)).map((a) => a.item);
    if (
      checks.length &&
      !(await ChatView.confirm(
        root,
        'Разрешить запуск команд галактики?',
        checks.map(commandText).join('\n\n'),
      ))
    )
      return;
    const results: CheckResult[] = [];
    const run = async (item: (typeof checks)[number]) => {
      signal.throwIfAborted();
      cleanEditors(root);
      if (!commands().some((current) => commandText(current) === commandText(item)))
        throw new Error('Команда изменилась после подтверждения. Выберите проверки заново.');
      this.status = item.label + ' · вывод в «Cognidoc · Проверки»';
      this.publish();
      this.output.show(true);
      this.output.appendLine('\n' + commandText(item));
      const result = await runCheck(root, item, signal, (chunk) => this.output.append(chunk));
      results.push(result);
      this.session.feedback = checkSummary(results);
      this.note(checkSummary([result]), !result.stopped && result.code !== 0 ? 'error' : 'info');
    };
    for (const item of checks.filter((c) => !c.launch)) await run(item);
    signal.throwIfAborted();
    if (selected.includes(docs)) await this.updateDocs(root, signal);
    for (const item of checks.filter((c) => c.launch)) await run(item);
  }

  private async updateDocs(root: string, signal: AbortSignal) {
    this.status = 'Проверяю публикацию…';
    this.publish();
    const client = clientFor(root);
    const previous = await client.publication(signal);
    const item = generator(root, configuration(root).get('generatorPath', ''), previous);
    if (
      !(await ChatView.confirm(
        root,
        'Обновить документацию и опубликовать её в базе?',
        'Запуск CLI читает конфигурацию галактики и может потребовать времени и платных запросов к моделям.\n' +
          commandText(item),
      ))
    )
      return false;
    signal.throwIfAborted();
    cleanEditors(root);
    this.status = 'Генерация · вывод в «Cognidoc · Проверки»';
    this.publish();
    this.output.show(true);
    this.output.appendLine('\n' + commandText(item));
    const result = await runCheck(root, item, signal, (chunk) => this.output.append(chunk));
    signal.throwIfAborted();
    if (result.code !== 0) throw new Error(checkSummary([result]));
    this.status = 'Сверяю индекс с файлами на диске…';
    this.publish();
    cleanEditors(root);
    const pages = await client.reload(previous, this.pending(root) ?? [], signal);
    await this.context.workspaceState.update('pending:' + root, undefined);
    this.note('Документация обновлена. Загружено страниц · ' + pages);
    return true;
  }
}
