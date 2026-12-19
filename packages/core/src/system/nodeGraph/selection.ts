import type { AtomicNode, NodeGraph } from '@cognidoc/contracts';
import type { RunContext } from '../orchestration/run/context';
import type { ProjectStructure } from '../orchestration/run/structure';
import type { Context } from './context';
import { buildTestCorpus } from './testCorpus';

type Role = NonNullable<AtomicNode['role']>;
type Decision = { role: Role; reason: string };

/** Тестовые вызовы сохраняются в explicit, но не увеличивают число рабочих потребителей. */
export function separateTests(
  run: Pick<RunContext, 'being' | 'store' | 'syntax'>,
  graph: NodeGraph,
  ctx: Context,
): void {
  const tests = buildTestCorpus(run, graph, ctx);
  ctx.tests = tests;
  for (const node of graph.nodes)
    if (!node.external && (tests.testFiles.has(node.relPath) || tests.testIds.has(node.id)))
      node.test = true;
  for (const [id, links] of ctx.neighbours)
    if (!ctx.byId.get(id)?.test && links.some((link) => link.node.test))
      ctx.neighbours.set(
        id,
        links.filter((link) => !link.node.test),
      );
  graph.testLinks = [...tests.links].flatMap(([productionId, links]) =>
    links.map(({ testId, relPath, fromLine, toLine, title, method, reliability, confidence }) => ({
      productionId,
      testId,
      relPath,
      fromLine,
      toLine,
      title,
      method,
      reliability,
      confidence,
    })),
  );
}

function decision(role: Role, reason: string): Decision {
  return { role, reason };
}

const effects =
  /\b(?:await|yield|raise|throw)\b|\b(?:panic|emit|dispatch|publish|subscribe|register|listen|send|write|save|commit|execute|connect|mount|render|enqueue|fetch)\s*\(/;
const entryCode =
  /(?:\b(?:func|fn|def|function|int|void)\s+main\s*\(|__name__\s*==\s*['"]__main__['"]|require\.main\s*===?\s*module)/;
const protocolUse =
  /\b(?:fetch|route|register|listen|subscribe|emit|send|publish|dispatch|request|config\.get|app\.(?:get|post|put|delete|use))\s*\(/;

/** Предварительный отбор ничего не удаляет и не обращается к модели. */
export function selectNodes(
  run: RunContext,
  graph: NodeGraph,
  ctx: Context,
  structure: ProjectStructure,
  moduleSyntax: Set<string>,
): { units: AtomicNode[]; counts: Record<Role, number>; decisions: Map<string, Decision> } {
  const decisions = new Map<string, Decision>();
  const counts = { primary: 0, context: 0, aggregate: 0, excluded: 0 };
  const interfaces = new Set(
    (graph.interfaces ?? []).filter((i) => i.method !== 'config.handler').map((i) => i.nodeId),
  );
  const exposed = new Set<string>();
  const settings = new Set<string>();
  const children = new Map<string, AtomicNode[]>();
  for (const edge of graph.explicit) {
    if (edge.status !== 'resolved' || !edge.to || ctx.byId.get(edge.from)?.test) continue;
    if (edge.kind === 'exports') exposed.add(edge.to);
    if (edge.kind === 'imports')
      for (const binding of edge.bindings ?? [])
        if (binding.status === 'resolved' && binding.to) exposed.add(binding.to);
  }
  for (const n of graph.nodes) {
    if (n.external || !n.parentId) continue;
    if (!children.has(n.parentId)) children.set(n.parentId, []);
    children.get(n.parentId)!.push(n);
    if (n.kind === 'настройка') settings.add(n.relPath);
  }
  structure.topology.layers.forEach((layer, index) => {
    for (const part of layer)
      for (const id of part.fileIds) {
        const file = structure.fileById.get(id)!;
        ctx.topology.set(file.relPath, { layer: index, cycle: part.isCycle });
      }
  });

  function classify(node: AtomicNode): Decision {
    if (node.external) return decision('context', 'external');
    const file = structure.fileByPath.get(node.relPath);
    if (file?.isBinary || !ctx.snippets.get(node.id)?.trim())
      return decision('excluded', 'no-source');
    if (moduleSyntax.has(node.id)) return decision('context', 'module-syntax');
    const container = node.kind === 'файл' && ctx.containers.has(node.id);
    const all = run.config.nodeOptions?.documentAll;
    if (all && !container) return decision('primary', 'documentAll');
    if (node.test) return decision('context', 'test');
    if (
      file?.classification?.category === 'generated' &&
      file.classification.source === 'deterministic' &&
      // Рукописный публичный контракт тоже может находиться в .d.ts.
      !(node.relPath.endsWith('.d.ts') && exposed.has(node.id)) &&
      !interfaces.has(node.id) &&
      !ctx.interactions.has(node.id)
    )
      return decision('excluded', 'generated');
    if (container) {
      // У настроек одна обзорная карточка вместо отдельных вызовов на каждое поле.
      if (settings.has(node.relPath) && !all) return decision('primary', 'configuration');
      return decision('context', 'module');
    }
    const text = ctx.snippets.get(node.id)!;
    const direct = ctx.neighbours.get(node.id) ?? [];
    const consumers = direct.filter(
      ({ incoming, edge }) => incoming && edge.kind !== 'exports' && edge.kind !== 'imports',
    );
    const publicName = exposed.has(node.id);
    const boundary = interfaces.has(node.id) || ctx.interactions.has(node.id);
    const parent = node.parentId && ctx.byId.get(node.parentId);
    const nested = !!parent && parent.kind !== 'файл';
    if (boundary) return decision('primary', 'interaction');
    if (node.kind === 'настройка') return decision('aggregate', 'setting');
    if (node.kind === 'свойство' && !publicName && !consumers.length && !effects.test(text))
      return decision('aggregate', 'member');
    const scope = ctx.module?.(node);
    if (scope?.publicEntry || (!nested && entryCode.test(text)))
      return decision('primary', 'entry');
    if (publicName || /^(?:public\s+|pub\s+|export\s+)(?!\{|\*)/.test(text.trimStart()))
      return decision('primary', 'export');
    if (ctx.tests?.links.get(node.id)?.some((test) => test.reliability === 'strong'))
      return decision('primary', 'tested');
    if (consumers.some(({ node: other }) => other.relPath !== node.relPath))
      return decision('primary', 'cross-module');
    if (
      consumers.some(
        ({ edge, node: other }) =>
          ctx.forwards?.has(edge) ||
          protocolUse.test(ctx.rows(other.id)[edge.line - other.fromLine] ?? ''),
      )
    )
      return decision('primary', 'transport');
    if (new Set(consumers.map(({ node }) => node.id)).size > 1)
      return decision('primary', 'shared');
    const calls = direct.some(({ incoming, edge }) => !incoming && edge.kind === 'calls');
    const effect = effects.test(text);
    const complex =
      node.toLine - node.fromLine >= 8 ||
      text.length > 450 ||
      (calls && /\b(?:if|catch|switch|match|for|while)\b/.test(text));
    const cycle = ctx.topology.get(node.relPath)?.cycle;
    if (node.kind === 'фрагмент') {
      if (!node.incomplete && (scope?.entry || calls || effect || /\w+\s*\(/.test(text)))
        return decision('primary', 'initialization');
      return decision('aggregate', 'fragment');
    }
    if (effect && (calls || node.kind === 'метод' || !nested)) return decision('primary', 'effect');
    if (complex && (!nested || node.kind === 'метод' || consumers.length))
      return decision('primary', 'implementation');
    if (nested) return decision('aggregate', 'member');
    if (scope?.entry && (calls || consumers.length)) return decision('primary', 'entry');
    if (consumers.length && (cycle || scope?.architectureHint || scope?.comment))
      return decision('primary', 'architecture');
    if (
      consumers.some(
        ({ edge, node: other }) =>
          edge.kind === 'calls' &&
          /\breturn\b/.test(ctx.rows(other.id)[edge.line - other.fromLine] ?? '') &&
          ctx.neighbours.get(other.id)?.some((link) => link.incoming && link.edge.kind === 'calls'),
      )
    )
      return decision('primary', 'returned');
    if (calls && consumers.length) return decision('primary', 'coordinator');
    if (consumers.length || calls) return decision('context', 'local');
    return decision('aggregate', 'module-detail');
  }

  const active = new Set<string>();
  for (const node of graph.nodes) {
    const result = classify(node);
    decisions.set(node.id, result);
    node.role = result.role;
    if (node.role === 'primary') active.add(node.relPath);
  }
  // Адаптер без экспорта или полноценной грамматики всё равно даёт точку
  // входа в содержательный модуль. Чистый barrel и тестовый модуль её не получают.
  for (const file of graph.nodes) {
    if (
      file.kind !== 'файл' ||
      active.has(file.relPath) ||
      file.test ||
      file.external ||
      file.role === 'excluded'
    )
      continue;
    const options = (children.get(file.id) ?? []).filter(
      (n) => !n.test && n.role !== 'excluded' && !moduleSyntax.has(n.id),
    );
    const best = options.find((n) => n.kind !== 'фрагмент' && n.kind !== 'свойство') ?? options[0];
    if (best) {
      best.role = 'primary';
      decisions.set(best.id, decision('primary', 'module-representative'));
    }
  }
  for (const node of graph.nodes) {
    counts[node.role!]++;
    if (node.role !== 'aggregate' || !node.parentId) continue;
    let owner = ctx.byId.get(node.parentId);
    while (owner && owner.role !== 'primary' && owner.parentId)
      owner = ctx.byId.get(owner.parentId);
    if (!owner) continue;
    node.aggregateOf = owner.id;
    if (!ctx.members.has(owner.id)) ctx.members.set(owner.id, []);
    ctx.members.get(owner.id)!.push(node);
  }
  const units = graph.nodes.filter((n) => n.role === 'primary');
  return { units, counts, decisions };
}
