import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import type { AtomicNode, CoreSettings, NodeGraph } from '@cognidoc/contracts';
import type { SyntaxNode } from '../../syntax/node';
import { FileStore } from '../being/fileStore';
import { buildDependencyGraph } from '../graph/importGraph';
import { inspectNodeGraphConfig } from '../orchestration/generation';
import { readSelection } from '../orchestration/selected';
import { callContract, contractLinks, type CallContract } from './callContract';
import { indexGraph, indexInteractions, type Context } from './context';
import { manifests, moduleContext } from './moduleContext';
import { investigateRelations } from './relations';
import { immediate, scenarioContext } from './scenario';
import { separateTests } from './selection';
import { buildNodeStructure, createNodeSyntaxIndex } from './structure';

type FocusInput = {
  rootDir: string;
  graph: NodeGraph;
  nodeId: string;
  fileFingerprints?: Record<string, string>;
  settings?: CoreSettings;
  signal?: AbortSignal;
};

const MAX_FILES = 24;
const MAX_SOURCE = 9000;
const MAX_CONTEXT = 24000;
const MAX_TYPES = 6;

function local(graph: NodeGraph, node?: AtomicNode): node is AtomicNode {
  return !!node && !node.external && node.projectId === graph.projectId && node.role !== 'excluded';
}

/** Независимые квоты для потребителей и зависимостей, без перехода через весь файл-владелец. */
function routes(ctx: Context, root: AtomicNode, depth: number) {
  const visited = new Set([root.id]);
  const routes: {
    node: AtomicNode;
    caller: AtomicNode;
    target: AtomicNode;
    line: number;
    kind: string;
    level: number;
  }[] = [];
  let limited = false;
  let frontier = [
    { node: root, incoming: true },
    { node: root, incoming: false },
  ];
  for (let level = 1; level <= depth && frontier.length; level++) {
    const next: typeof frontier = [];
    for (const { node, incoming } of frontier) {
      const links = immediate(ctx.neighbours.get(node.id) ?? [], incoming, ctx).filter(
        (link) =>
          !link.node.external &&
          !link.node.test &&
          link.node.role !== 'excluded' &&
          !visited.has(link.node.id),
      );
      const take = level === 1 ? 5 : 1;
      if (links.length > take) limited = true;
      for (const link of links.slice(0, take)) {
        if (routes.length >= 22) {
          limited = true;
          break;
        }
        visited.add(link.node.id);
        routes.push({
          node: link.node,
          caller: incoming ? link.node : node,
          target: incoming ? node : link.node,
          line: link.edge.line,
          kind: link.edge.kind,
          level,
        });
        if (['calls', 'extends', 'implements'].includes(link.edge.kind))
          next.push({ node: link.node, incoming });
      }
    }
    frontier = next;
  }
  return { routes, limited };
}

function plan(graph: NodeGraph, root: AtomicNode, ctx: Context, depth: number) {
  const paths = new Set([root.relPath]);
  const add = (id?: string) => {
    const node = id ? ctx.byId.get(id) : undefined;
    if (local(graph, node)) paths.add(node.relPath);
  };
  const { routes: chain, limited } = routes(ctx, root, depth);
  // Вызовы в теле не должны вытеснять типы параметров и результата.
  const contracts = contractLinks(ctx, root).slice(0, MAX_TYPES);
  for (const { node } of contracts) add(node.id);
  for (const step of chain) if (step.level === 1) add(step.node.id);
  const tests = (graph.testLinks ?? [])
    .filter((t) => t.productionId === root.id)
    .sort((a, b) => b.confidence - a.confidence);
  for (const test of tests.slice(0, 3)) add(test.testId);
  if (!tests.length)
    for (const link of immediate(ctx.neighbours.get(root.id) ?? [], true, ctx)
      .filter((link) => link.node.test)
      .slice(0, 3))
      add(link.node.id);
  // При импорте через посредника без его исходника теряется связь с объявлением.
  const targets = new Set([
    root.id,
    ...contracts.map((link) => link.node.id),
    ...chain.map((step) => step.node.id),
  ]);
  // Сохраняем возможность разрешить реэкспорт и на втором шаге цепочки.
  const callers = new Set([root.relPath, ...chain.map((step) => step.node.relPath)]);
  for (const edge of graph.explicit) {
    if (edge.kind !== 'imports' || edge.status !== 'resolved') continue;
    const caller = ctx.byId.get(edge.from);
    if (
      caller &&
      (callers.has(caller.relPath) || paths.has(caller.relPath)) &&
      edge.bindings?.some((b) => b.status === 'resolved' && b.to && targets.has(b.to))
    )
      add(edge.to);
  }
  for (const step of chain) if (step.level > 1) add(step.node.id);
  // В публикации ещё нет карты передачи результата. Проверяем соседние вызовы
  // в коде потребителя и даём scenarioContext подтвердить передачу по AST.
  if (depth > 1)
    for (const step of chain) {
      if (step.level !== 1 || step.target !== root || step.kind !== 'calls') continue;
      const candidates = immediate(ctx.neighbours.get(step.caller.id) ?? [], false, ctx)
        .filter(
          (link) =>
            link.edge.kind === 'calls' && link.node.id !== root.id && link.edge.line >= step.line,
        )
        .sort((a, b) => a.edge.line - b.edge.line);
      for (const link of candidates.slice(0, 2)) add(link.node.id);
    }
  const hypotheses = (ctx.interactions.get(root.id) ?? [])
    .filter((h) => h.verdict?.status !== 'refuted')
    .sort((a, b) => b.confidence - a.confidence)
    .slice(0, 3);
  for (const item of hypotheses) {
    add(item.from);
    add(item.to);
    for (const id of item.candidates?.slice(0, 2) ?? []) add(id);
    for (const e of item.evidence.slice(0, 2)) add(e.nodeId);
  }
  for (const id of ctx.known.get(root.id)?.sources.slice(0, 5) ?? []) add(id);
  // Помогают разрешить реэкспорт, пакет и его публичную поверхность.
  const files = graph.nodes.filter((n) => n.kind === 'файл' && local(graph, n));
  for (const n of files)
    if (
      Object.values(manifests).includes(n.name) &&
      (posix.dirname(n.relPath) === '.' || root.relPath.startsWith(posix.dirname(n.relPath) + '/'))
    )
      paths.add(n.relPath);
  const module = files.find((n) => n.relPath === root.relPath);
  if (module)
    for (const { node, edge, incoming } of ctx.neighbours.get(module.id) ?? [])
      if (!incoming && edge.kind === 'imports') add(node.id);
  return {
    paths: [...paths].slice(0, MAX_FILES),
    limited: limited || paths.size > MAX_FILES || tests.length > 3,
    hypotheses,
  };
}

function numbered(text: string, from: number, limit: number, focus?: number) {
  const rows = text.split(/\r?\n/);
  let first = 0;
  if (focus && text.length > limit)
    first = Math.max(0, Math.min(rows.length - 1, focus - from) - 2);
  const code = FileStore.withLineNumbers(rows.slice(first).join('\n'), first + from);
  if (code.length <= limit) return (first ? '…\n' : '') + code;
  return focus
    ? code.slice(0, limit) + '…'
    : code.slice(0, Math.floor(limit * 0.7)) +
        '\n[… пропуск …]\n' +
        code.slice(-Math.floor(limit * 0.3)).replace(/^[^\n]*\n/, '');
}

/** Адреса берём из опубликованного графа. Перед обращением к авторам заново
 * разрешаем выбранные исходники, не доверяя старым номерам строк и телам. */
export async function prepareNodeFocus(input: FocusInput): Promise<{
  fingerprint: string;
  fileCount: number;
  current(): Promise<boolean>;
  materialize(): { node: AtomicNode; context: string; limits: string[]; contract?: CallContract };
}> {
  const { graph, nodeId, settings = {}, signal } = input;
  const published = indexGraph(graph, new Map());
  const root = published.byId.get(nodeId);
  if (
    !local(graph, root) ||
    root.kind === 'файл' ||
    root.kind === 'file' ||
    graph.nodes.filter((n) => n.id === nodeId).length !== 1
  )
    throw new Error('Выберите локальную сущность из текущего графа проекта.');
  const depth = Math.min(3, 1 + (settings.nodeGraph?.maxDepth ?? 2));
  const selection = plan(graph, root, published, depth);
  const missing = new Set<string>();
  const options = {
    rootDir: input.rootDir,
    paths: [root.relPath],
    contextPaths: selection.paths.slice(1),
    settings,
    signal,
  };
  const data = await readSelection(options, missing);
  const { being, store, identity, config } = data;
  config.nodeOptions = settings.nodeGraph;
  const changed = selection.paths.filter(
    (p) => !input.fileFingerprints?.[p] || input.fileFingerprints[p] !== identity.fingerprints[p],
  );
  const fingerprint = createHash('sha256')
    .update(
      JSON.stringify([
        graph.projectId,
        nodeId,
        inspectNodeGraphConfig(settings),
        identity.fingerprints,
        selection.paths,
        changed,
      ]),
    )
    .digest('hex');
  return {
    fingerprint,
    fileCount: being.files.length,
    async current() {
      const now = await readSelection(options, new Set());
      return JSON.stringify(identity.fingerprints) === JSON.stringify(now.identity.fingerprints);
    },
    materialize() {
      signal?.throwIfAborted();
      let targetTree: SyntaxNode | undefined;
      const syntax = createNodeSyntaxIndex(undefined, (tree, file) => {
        if (file.relPath === root.relPath) targetTree = tree;
      });
      const session = { being, store, syntax, config };
      const structure = buildDependencyGraph(being, store, syntax);
      const parsed = buildNodeStructure(session, structure, graph.projectId);
      const node = parsed.nodes.find((n) => n.id === nodeId);
      if (
        !node ||
        node.kind !== root.kind ||
        node.relPath !== root.relPath ||
        node.name !== root.name
      )
        throw new Error(
          'Не удалось найти выбранное объявление в текущем коде. Обновите граф проекта.',
        );
      const fresh = new Set(
        parsed.nodes
          .filter((n) => !changed.includes(n.relPath) && published.byId.get(n.id)?.hash === n.hash)
          .map((n) => n.id),
      );
      for (const n of parsed.nodes)
        if (fresh.has(n.id)) {
          const previous = published.byId.get(n.id)!;
          n.role = previous.role;
          n.test = previous.test;
        }
      const slice: NodeGraph = {
        version: 1,
        projectId: graph.projectId,
        nodes: parsed.nodes,
        explicit: parsed.explicit,
        hypotheses: selection.hypotheses.filter(
          (h) =>
            fresh.has(h.from) &&
            (!h.to || fresh.has(h.to)) &&
            h.evidence.every((e) => fresh.has(e.nodeId)),
        ),
        limitations: [],
        documentation: graph.documentation.filter(
          (d) => fresh.has(d.id) && d.sources.every((id) => fresh.has(id)),
        ),
      };
      const ctx = indexGraph(slice, parsed.snippets, parsed.usageLines);
      ctx.forwards = parsed.forwards;
      separateTests(session, slice, ctx);
      // Протокол, событие или маршрут могут измениться вместе с адресатом.
      // Гипотезы по текущим строкам остаются отделены от явных связей.
      const interactions = investigateRelations(
        parsed.nodes.filter((n) => !ctx.tests?.testFiles.has(n.relPath)),
        parsed.snippets,
        parsed.explicit,
      );
      const existing = new Set(slice.hypotheses.map((h) => h.id));
      for (const h of interactions.hypotheses)
        if (!existing.has(h.id) && (h.from === nodeId || h.to === nodeId)) slice.hypotheses.push(h);
      indexInteractions(ctx, slice.hypotheses);
      slice.interfaces = interactions.interfaces;
      ctx.module = moduleContext(session, slice);
      const scenario = scenarioContext(session, node, ctx);
      const chain = routes(ctx, node, depth);
      const limits = [
        'Адресная выборка до ' +
          depth +
          ' переходов. Ненайденные связи и динамические вызовы могут существовать.',
      ];
      if (node.incomplete) limits.push('Разбор объявления неполный.');
      if (selection.limited || chain.limited || scenario.contextLimited)
        limits.push('Часть связей не подтверждена или не поместилась в выборку.');
      if (changed.length)
        limits.push(
          'Граф не полностью сверен или исходники изменились. Отдельные связи за пределами выборки могли устареть. Файлов без совпадения — ' +
            changed.length +
            '.',
        );
      if (missing.size) limits.push('Недоступно файлов контекста — ' + missing.size + '.');
      const own = parsed.snippets.get(node.id);
      if (!own?.trim()) throw new Error('Исходный код выбранного узла недоступен.');
      const contract = callContract(targetTree, node, own);
      const types = contractLinks(ctx, node, contract?.toLine ?? node.fromLine);
      const priority = types.slice(0, MAX_TYPES);
      const typeIds = new Set(priority.map((link) => link.node.id));
      if (types.length > priority.length) limits.push('Показана часть связанных типов.');
      const source = numbered(own, node.fromLine, MAX_SOURCE);
      if (source.includes('[… пропуск …]'))
        limits.push('Показаны начало и конец большого объявления.');
      const parts = [
        'Текущий исходник ' + node.relPath + ':' + node.fromLine + '–' + node.toLine,
        source,
      ];
      // Сохраняем определения целиком, если они помещаются в долю бюджета каждого типа.
      const typeBudget = Math.min(1600, Math.floor(4200 / Math.max(priority.length, 1)));
      for (const { node: target, edge } of priority) {
        const body = parsed.snippets.get(target.id);
        if (!body) continue;
        const excerpt = numbered(body, target.fromLine, typeBudget);
        const alias = edge.reference === target.name ? '' : ' (в коде ' + edge.reference + ')';
        parts.push(
          'Связанный тип ' + target.name + alias + ' в ' + target.relPath + ':' + target.fromLine,
          excerpt,
        );
        if (excerpt.includes('[… пропуск …]'))
          limits.push('Определение ' + target.name + ' показано частично.');
      }
      const hint = ctx.known.get(node.id);
      if (hint)
        parts.push(
          'Предыдущий разбор, требует проверки по коду. ' +
            [hint.description, ...hint.questions].join(' ').slice(0, 600),
        );
      const left = () => MAX_CONTEXT - 1800 - parts.join('\n').length;
      const add = (value: string) => {
        if (value.length < left()) parts.push(value);
        else if (!limits.includes('Контекст ограничен бюджетом.'))
          limits.push('Контекст ограничен бюджетом.');
      };
      for (const entry of scenario.context) add(entry);
      // Имя лишь ранжирует уже разрешённые связи. Например, для facts.bindings
      // полезно видеть объявление элемента массива, на которое ссылается поле.
      if (depth > 1 && priority.length) {
        const words = new Set(own.match(/[\p{L}\p{N}_$]+/gu));
        const seen = new Set(typeIds);
        for (const field of parsed.nodes) {
          if (!field.parentId || !typeIds.has(field.parentId) || !words.has(field.name)) continue;
          for (const { edge, node: target, incoming } of ctx.neighbours.get(field.id) ?? []) {
            if (incoming || edge.kind !== 'uses' || !local(slice, target) || seen.has(target.id))
              continue;
            const text = parsed.snippets.get(target.id);
            if (!text || seen.size >= typeIds.size + 3) continue;
            seen.add(target.id);
            add(
              'Определение для поля ' +
                ctx.byId.get(field.parentId)!.name +
                '.' +
                field.name +
                ' в ' +
                target.relPath +
                ':' +
                target.fromLine +
                '\n' +
                numbered(text, target.fromLine, 600),
            );
          }
        }
      }
      for (const answer of hint?.answers?.slice(0, 2) ?? [])
        if (answer.sources.every((id) => fresh.has(id)))
          add(
            'Ранее разобранный вопрос, проверь по коду — ' +
              (answer.question + ' ' + answer.answer).slice(0, 450),
          );
      for (const item of selection.hypotheses) {
        if (slice.hypotheses.includes(item)) continue;
        const peer = published.byId.get(item.from === node.id ? (item.to ?? '') : item.from);
        const label = peer ? peer.relPath + ' ' + peer.name : 'адрес не установлен';
        add(
          'Гипотеза снимка, перепроверить (' +
            item.status +
            ', ' +
            item.type +
            ') ' +
            label +
            ' — ' +
            item.detail.slice(0, 260),
        );
      }
      // Краткие цитаты вдоль обеих цепочек прежде расширенных тел соседей.
      for (const step of chain.routes) {
        if (typeIds.has(step.node.id)) continue;
        const line = ctx.rows(step.caller.id)[step.line - step.caller.fromLine];
        add(
          'Переход ' +
            step.level +
            ' (' +
            step.kind +
            ') ' +
            step.caller.name +
            ' → ' +
            step.target.name +
            ' в ' +
            step.caller.relPath +
            ':' +
            step.line +
            (line ? '\n' + numbered(line, step.line, 280, step.line) : ''),
        );
      }
      for (const hypothesis of slice.hypotheses.slice(0, 3)) {
        for (const evidence of hypothesis.evidence.slice(0, 3)) {
          const other = ctx.byId.get(evidence.nodeId);
          if (!other || other.id === node.id) continue;
          const row = ctx.rows(other.id)[evidence.fromLine - other.fromLine];
          if (row)
            add(
              'Свидетельство по гипотезе ' +
                hypothesis.type +
                ' (' +
                evidence.direction +
                ') ' +
                other.relPath +
                '\n' +
                numbered(row, evidence.fromLine, 380, evidence.fromLine),
            );
        }
      }
      for (const test of (slice.testLinks ?? [])
        .filter((t) => t.productionId === node.id)
        .slice(0, 3)) {
        const file = being.files.find((f) => f.relPath === test.relPath);
        if (!file) continue;
        const excerpt = store
          .load(file)
          ?.content.split(/\r?\n/)
          .slice(test.fromLine - 1, test.toLine)
          .join('\n');
        if (excerpt)
          add(
            'Строки теста (' +
              test.reliability +
              ', ' +
              test.method +
              ') ' +
              test.relPath +
              ' — ' +
              test.title.slice(0, 160) +
              '\n' +
              numbered(excerpt, test.fromLine, 700),
          );
      }
      for (const step of chain.routes) {
        if (typeIds.has(step.node.id)) continue;
        const text = parsed.snippets.get(step.node.id);
        if (!text) continue;
        add(
          'Код ' +
            step.node.name +
            ' в ' +
            step.node.relPath +
            '\n' +
            numbered(
              text,
              step.node.fromLine,
              step.level === 1 ? 900 : 410,
              step.caller === step.node ? step.line : undefined,
            ),
        );
      }
      const bounds = [...limits, ...graph.limitations.slice(0, 3).map((x) => x.slice(0, 220))].join(
        ' ',
      );
      return {
        node,
        contract,
        context: parts.join('\n') + '\nГраницы исследования. ' + bounds,
        limits,
      };
    },
  };
}
