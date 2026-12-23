import { setImmediate as yieldTurn } from 'node:timers/promises';
import type { AtomicNode, DeepNodePlan, NodeGraph } from '@cognidoc/contracts';
import { deepLinks, type DeepLink } from '@cognidoc/contracts/deep-node';
import { FileStore } from '../being/fileStore';
import { buildDependencyGraph } from '../graph/importGraph';
import type { readSelection } from '../orchestration/selected';
import { deepPaths, type DeepPaths } from './deepPaths';
import { buildNodeStructure, createNodeSyntaxIndex } from './structure';

export type DeepSource = { node: AtomicNode; title: string; header: string; code: string };

export function selectDeepNodes(
  graph: NodeGraph,
  plan: DeepNodePlan,
  selection: string[],
): AtomicNode[] {
  const selected = new Set(selection);
  const items = [plan.root, ...plan.nodes.filter((item) => selected.has(item.id))];
  if (
    selected.size !== selection.length ||
    selected.has(plan.root.id) ||
    items.length !== selected.size + 1
  )
    throw new Error('Выбранные узлы не соответствуют плану глубокого разбора.');
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  return items.map((item) => {
    const node = byId.get(item.id);
    if (
      !node ||
      node.external ||
      node.role === 'excluded' ||
      node.projectId !== graph.projectId ||
      node.relPath !== item.relPath
    )
      throw new Error('Выбранный узел недоступен. Обновите граф.');
    return node;
  });
}

const roles = {
  root: 'Центральный узел',
  direct: 'Прямая зависимость',
  indirect: 'Транзитивная зависимость',
  consumer: 'Потребитель',
  context: 'Смежный вызов потребителя',
};

/** Узлы с одним путём делят файл и синтаксическое дерево, но не диапазон кода.
 * При снятой галочке у посредника переход через него остаётся непроверенным. */
export async function deepSources(
  data: Awaited<ReturnType<typeof readSelection>>,
  nodes: AtomicNode[],
  plan: DeepNodePlan,
  signal: AbortSignal,
  fileFingerprints?: Record<string, string>,
): Promise<{
  sources: DeepSource[];
  links: DeepLink[];
  limits: string[];
  paths: DeepPaths;
}> {
  const { being, store } = data;
  const root = nodes[0]!;
  const syntax = createNodeSyntaxIndex();
  for (const file of being.files) {
    await yieldTurn();
    signal.throwIfAborted();
    syntax.get(file, store.load(file)!.content);
  }
  const structure = buildDependencyGraph(being, store, syntax);
  const parsed = buildNodeStructure({ being, store, syntax }, structure, root.projectId);
  const byId = new Map(parsed.nodes.map((n) => [n.id, n]));
  const items = new Map([plan.root, ...plan.nodes].map((n) => [n.id, n]));
  const selected = new Set(nodes.map((n) => n.id));
  const routes = new Map<string, string[]>();
  const actual = deepLinks({ ...parsed, projectId: root.projectId, hypotheses: [] }).filter(
    (e) => selected.has(e.from) && selected.has(e.to),
  );
  const edges = new Set(actual.map((e) => e.from + '\0' + e.to));
  const links: DeepLink[] = [...actual];
  for (const e of plan.links) {
    if (!selected.has(e.from) || !selected.has(e.to) || edges.has(e.from + '\0' + e.to)) continue;
    links.push({ from: e.from, to: e.to, kind: e.kind });
  }
  for (const { from, to, kind, line } of links) {
    const info = routes.get(from) ?? [];
    const dest = items.get(to)!;
    info.push(
      (line ? 'строка ' + line + ' · ' : 'По снимку, требует проверки · ') +
        kind +
        ' → ' +
        dest.name +
        ' (' +
        dest.relPath +
        ':' +
        (byId.get(to)?.fromLine ?? dest.fromLine) +
        ')',
    );
    routes.set(from, info);
  }
  const sources = nodes.map((previous) => {
    const item = items.get(previous.id)!;
    const node = byId.get(previous.id);
    const body = parsed.snippets.get(previous.id);
    if (
      !node ||
      !body?.trim() ||
      node.name !== previous.name ||
      node.kind !== previous.kind ||
      node.relPath !== previous.relPath
    )
      throw new Error(
        'Объявление ' + item.name + ' не найдено в ' + item.relPath + '. Обновите граф и выбор.',
      );
    const title = item.name + ' · ' + node.relPath + ':' + node.fromLine + '–' + node.toLine;
    node.test = previous.test;
    const header = [
      roles[item.role] + (item.depth ? ' (уровень ' + item.depth + ')' : '') + ' · ' + title,
      previous.test ? 'Тестовое объявление.' : '',
      ...(routes.get(node.id) ?? []),
    ]
      .filter(Boolean)
      .join('\n');
    return { title, node, header, code: FileStore.withLineNumbers(body, node.fromLine) };
  });
  const limits = [...plan.limitations];
  if (links.length > actual.length)
    limits.push('Путь через связь из снимка нуждается в повторной проверке в точке перехода.');
  if (sources.some((s, i) => s.node.hash !== nodes[i]!.hash || s.node.incomplete))
    limits.push(
      'Из-за изменений исходников или неполного разбора в плане могут отсутствовать новые связи.',
    );
  if (plan.nodes.length + 1 > nodes.length)
    limits.push('Часть узлов исключена из разбора по выбору пользователя.');
  const missing = fileFingerprints
    ? Object.keys(data.identity.fingerprints).filter(
        (p) => fileFingerprints[p] !== data.identity.fingerprints[p],
      )
    : undefined;
  const paths = deepPaths({
    nodes: sources.map((s) => s.node),
    plan,
    links,
    explicit: parsed.explicit,
    snippets: parsed.snippets,
    changed: sources.filter((s, i) => s.node.hash !== nodes[i]!.hash).map((s) => s.node.id),
    missing,
  });
  return { sources, links, limits, paths };
}
