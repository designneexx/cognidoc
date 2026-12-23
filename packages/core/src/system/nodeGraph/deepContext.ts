import type {
  AtomicNode,
  DeepNodeItem,
  DeepNodePlan,
  ExplicitRelation,
  NodeGraph,
} from '@cognidoc/contracts';
import { sourceNodes } from '@cognidoc/contracts/deep-node';
import { walk, type SyntaxNode } from '../../syntax/node';
import { buildDependencyGraph } from '../graph/importGraph';
import { readSelection } from '../orchestration/selected';
import { buildNodeStructure, createNodeSyntaxIndex } from './structure';

const MAX_CONSUMER_FILES = 12;
const wrappers = [
  'await_expression',
  'as_expression',
  'parenthesized_expression',
  'non_null_expression',
];

function block(node: SyntaxNode) {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (parent.type === 'statement_block') return parent;
    if (['arrow_function', 'function_expression', 'function_declaration'].includes(parent.type))
      return;
  }
}

/** Разбираем только сами аргументы и их значения. Имя ключа, тело
 * переданной функции и строка с совпавшим именем не являются аргументами. */
function values(node: SyntaxNode | null, names = new Set<string>(), calls = new Set<number>()) {
  const visit = (part: SyntaxNode | null) => {
    if (part) values(part, names, calls);
  };
  if (node) {
    if (['identifier', 'shorthand_property_identifier'].includes(node.type)) names.add(node.text);
    else if (node.type === 'call_expression') calls.add(node.startIndex);
    else if (node.type === 'pair') visit(node.childForFieldName('value'));
    else if (node.type === 'member_expression') visit(node.childForFieldName('object'));
    else if (wrappers.includes(node.type) || node.type === 'spread_element')
      visit(node.namedChildren[0] ?? null);
    else if (['arguments', 'object', 'array'].includes(node.type))
      node.namedChildren.forEach(visit);
  }
  return { names, calls };
}

/** Вложенный вызов, локальная const в одном блоке или её перебор через for … of.
 * Движение самого значения через границы функций предстоит проверить по коду. */
function suppliedBy(origin: SyntaxNode, destination: SyntaxNode) {
  const args = values(destination.childForFieldName('arguments'));
  if (args.calls.has(origin.startIndex)) return true;
  if (origin.endIndex > destination.startIndex) return false;
  let value = origin;
  while (value.parent && wrappers.includes(value.parent.type)) value = value.parent;
  const declaration = value.parent;
  if (
    declaration?.type !== 'variable_declarator' ||
    declaration.parent?.childForFieldName('kind')?.text !== 'const'
  )
    return false;
  const name = declaration.childForFieldName('name');
  const parent = block(declaration);
  const scope = block(destination);
  if (!parent || !scope || name?.type !== 'identifier') return false;
  if (parent.startIndex === scope.startIndex) return args.names.has(name.text);
  const loop = scope.parent;
  if (
    loop?.type !== 'for_in_statement' ||
    loop.parent?.startIndex !== parent.startIndex ||
    loop.childForFieldName('kind')?.text !== 'const' ||
    loop.childForFieldName('operator')?.text !== 'of' ||
    !values(loop.childForFieldName('right')).names.has(name.text)
  )
    return false;
  const left = loop.childForFieldName('left');
  if (!left) return false;
  const variables = left.type === 'array_pattern' ? left.namedChildren : [left];
  return variables.some((n) => n.type === 'identifier' && args.names.has(n.text));
}

const site = (line: number, reference: string) => line + ' ' + reference;

function callSites(tree: SyntaxNode) {
  const calls = new Map<string, SyntaxNode[]>();
  walk(tree, (node) => {
    if (node.type !== 'call_expression') return;
    const callee = node.childForFieldName('function');
    if (!callee || !['identifier', 'member_expression'].includes(callee.type)) return;
    const key = site(callee.startPosition.row + 1, callee.text);
    const entries = calls.get(key) ?? [];
    entries.push(node);
    calls.set(key, entries);
  });
  return calls;
}

/** Сверяем импорты по локальному и исходному именам и маршруту.
 * На этапе выбора файлов адресатов на диске может ещё не быть. */
function sameImport(
  previous: ExplicitRelation[],
  current: ExplicitRelation[],
  name: string,
  id: string,
) {
  for (const source of previous) {
    const alias = source.bindings?.find(
      (b) => b.local === name && b.to === id && b.status === 'resolved' && !b.typeOnly,
    );
    if (!alias) continue;
    return current.some(
      (now) =>
        now.reference === source.reference &&
        now.bindings?.some((c) => !c.typeOnly && c.local === name && alias.imported === c.imported),
    );
  }
  return false;
}

function candidates(
  caller: AtomicNode,
  sites: ReturnType<typeof callSites>,
  published: ExplicitRelation[],
  current: ExplicitRelation[],
  shift: number,
) {
  const oldImports = published.filter((e) => e.kind === 'imports' && e.status === 'resolved');
  const imports = current.filter((e) => e.kind === 'imports');
  const refs = new Map(
    current
      .filter((e) => e.kind === 'calls' && e.from === caller.id)
      .map((e) => [site(e.line, e.reference), e]),
  );
  const calls: { id: string; node: SyntaxNode }[] = [];
  for (const e of published) {
    if (e.kind !== 'calls' || e.from !== caller.id || e.status !== 'resolved' || !e.to) continue;
    const key = site(e.line + shift, e.reference);
    const actual = refs.get(key);
    const matches = sites.get(key);
    // Два вызова с совпадающим именем на одной строке могут быть в разных замыканиях.
    if (matches?.length !== 1) continue;
    if (
      actual?.to === e.to ||
      (actual?.status === 'unresolved' && sameImport(oldImports, imports, e.reference, e.to))
    )
      calls.push({ id: e.to, node: matches[0]! });
  }
  return calls;
}

/** Дополняет план до подтверждения выбора. Читаем лишь файлы прямых
 * вызывающих. Цели переходов по-прежнему выбираются из публикации. */
export async function addDeepContext(
  plan: DeepNodePlan,
  graph: NodeGraph,
  rootDir: string,
  signal?: AbortSignal,
): Promise<DeepNodePlan> {
  signal?.throwIfAborted();
  const nodes = sourceNodes(graph);
  const included = new Set(plan.nodes.map((n) => n.id));
  const consumerIds = new Set(
    plan.links
      .filter((l) => l.kind === 'calls' && l.to === plan.root.id && included.has(l.from))
      .map((l) => l.from),
  );
  const callers = [...nodes.values()].filter((n) => consumerIds.has(n.id) && !n.test);
  const files = [...new Set(callers.map((n) => n.relPath))];
  const paths = files.slice(0, MAX_CONSUMER_FILES);
  if (!paths.length) return plan;
  const read = await readSelection({ rootDir, paths, signal }).catch(() => {
    signal?.throwIfAborted();
    return undefined;
  });
  if (!read)
    return {
      ...plan,
      limitations: [
        ...plan.limitations,
        'Не удалось сверить смежные вызовы в файлах прямых потребителей.',
      ],
    };
  const sites = new Map<string, ReturnType<typeof callSites>>();
  const syntax = createNodeSyntaxIndex(undefined, (tree, file) =>
    sites.set(file.relPath, callSites(tree)),
  );
  const { being, store } = read;
  const parsed = buildNodeStructure(
    { being, store, syntax },
    buildDependencyGraph(being, store, syntax),
    graph.projectId,
  );
  const fresh = new Map(parsed.nodes.map((n) => [n.id, n]));
  const relevant = (edge: ExplicitRelation) =>
    fresh.has(edge.from) &&
    (edge.kind === 'imports' || (edge.kind === 'calls' && consumerIds.has(edge.from)));
  const published = graph.explicit.filter(relevant);
  const actual = parsed.explicit.filter(relevant);
  const additions = new Map<string, DeepNodeItem>();
  const links: DeepNodePlan['links'] = [];
  for (const caller of callers) {
    signal?.throwIfAborted();
    const tree = sites.get(caller.relPath);
    const current = fresh.get(caller.id);
    if (!tree || !current || current.incomplete || current.hash !== caller.hash) continue;
    const sameFile = (e: ExplicitRelation) => fresh.get(e.from)?.relPath === caller.relPath;
    const calls = candidates(
      caller,
      tree,
      published.filter(sameFile),
      actual.filter(sameFile),
      current.fromLine - caller.fromLine,
    );
    const roots = calls.filter((c) => c.id === plan.root.id);
    const added = new Set<string>();
    for (const { node, id } of calls) {
      const target = nodes.get(id);
      if (!target || target.test || included.has(id) || id === plan.root.id || added.has(id))
        continue;
      if (!roots.some((r) => suppliedBy(node, r.node) || suppliedBy(r.node, node))) continue;
      const { name, kind, owner, relPath, fromLine, toLine, codeLines } = target;
      additions.set(id, {
        id,
        name: owner ? owner + '.' + name : name,
        kind,
        relPath,
        fromLine,
        toLine,
        codeLines,
        role: 'context',
        depth: 2,
        description: graph.documentation.find((d) => d.id === id)?.description,
      });
      added.add(id);
      links.push({ from: caller.id, to: id, kind: 'calls' });
    }
  }
  if (!additions.size && files.length === paths.length) return plan;
  const limitations = [...plan.limitations];
  if (additions.size)
    limitations.push(
      'Контекст потребителя отобран по обращениям к аргументам и результату в исходниках. Передачу значений нужно проверять отдельно.',
    );
  if (files.length > paths.length)
    limitations.push(`Проверено файлов прямых потребителей — ${paths.length} из ${files.length}.`);
  return {
    ...plan,
    nodes: [...plan.nodes, ...additions.values()],
    links: [...plan.links, ...links],
    limitations,
  };
}
