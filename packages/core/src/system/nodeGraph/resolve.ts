import type { AtomicNode, ExplicitRelation } from '@cognidoc/contracts';
import type { DependencyGraph } from '../../types';
import type { TreeFacts } from './adapters';
import { moduleTargets } from './resolveImports';
import type { NodeStructure } from './structure';

export type NodeModule = {
  file: AtomicNode;
  spans: { node: AtomicNode; from: number; to: number }[];
  truncated: boolean;
  facts?: TreeFacts;
};

function enclosing(module: NodeModule, offset: number): AtomicNode {
  return (
    module.spans.findLast(({ from, to }) => from <= offset && to > offset)?.node ?? module.file
  );
}

type Target = Pick<ExplicitRelation, 'status' | 'to' | 'candidates'>;

function target(ids: string[]): Target {
  const candidates = [...new Set(ids)];
  if (candidates.length > 1) return { status: 'ambiguous', candidates };
  return candidates.length ? { status: 'resolved', to: candidates[0] } : { status: 'unresolved' };
}

type Imports = Map<string, Map<string, NodeModule>>;
type Binding = TreeFacts['bindings'][number];
type BoundName = NonNullable<ExplicitRelation['bindings']>[number];

function resolveImports(
  modules: Map<string, NodeModule>,
  graph: DependencyGraph,
  edges: ExplicitRelation[],
  snippets: Map<string, string>,
) {
  const lookup = moduleTargets(modules, snippets);
  const bySource = new Map<string, Map<string, (typeof graph.edges)[number]>>();
  for (const edge of graph.edges) {
    const list = bySource.get(edge.from) ?? new Map<string, typeof edge>();
    list.set(edge.specifier, edge);
    bySource.set(edge.from, list);
  }
  const imports: Imports = new Map();
  const names = new Map<Binding, BoundName>();
  for (const [id, module] of modules) {
    const { file, facts } = module;
    const bySpecifier = bySource.get(id);
    const bindings = new Map<string, NodeModule>();
    imports.set(file.id, bindings);
    if (!facts) {
      // Текстовый запасной адаптер даёт ориентир, но не подтверждает привязку.
      for (const edge of bySpecifier?.values() ?? []) {
        edges.push({
          from: file.id,
          kind: 'imports',
          form: 'text',
          reference: edge.specifier,
          line: 1,
          status: 'unresolved',
        });
      }
      continue;
    }
    const byOffset = new Map<number, Binding[]>();
    for (const binding of facts.bindings) {
      const entries = byOffset.get(binding.offset) ?? [];
      entries.push(binding);
      byOffset.set(binding.offset, entries);
    }
    for (const site of facts.imports) {
      const { line, specifier, form } = site;
      const edge = bySpecifier?.get(specifier);
      const { candidates, destination, ambiguous } = lookup(module, site, edge);
      const from =
        form === 'dynamic' || form === 'require' ? enclosing(module, site.offset).id : file.id;
      const record: ExplicitRelation = {
        from,
        kind: 'imports',
        form,
        reference: specifier,
        line,
        status: 'unresolved',
      };
      if (destination && !file.incomplete) {
        record.to = destination.file.id;
        record.status = 'resolved';
        bindings.set(specifier, destination);
      } else {
        if (ambiguous) record.status = 'ambiguous';
        else if (edge?.status === 'external' && !candidates.length) record.status = 'external';
        if (candidates.length) record.candidates = candidates;
      }
      for (const binding of byOffset.get(site.offset) ?? []) {
        if (binding.specifier !== specifier) continue;
        const { imported, local, typeOnly } = binding;
        const name: BoundName = {
          imported,
          local,
          ...(typeOnly && { typeOnly }),
          status: record.status,
        };
        (record.bindings ??= []).push(name);
        names.set(binding, name);
      }
      if (site.requireNames)
        record.bindings = site.requireNames.map((name) => ({ ...name, status: record.status }));
      edges.push(record);
    }
  }
  return { imports, names };
}

function declarations(module: NodeModule, name: string): string[] {
  return module.spans
    .filter(
      ({ node }) =>
        node.parentId === module.file.id &&
        !node.incomplete &&
        node.kind !== 'фрагмент' &&
        node.name === name,
    )
    .map(({ node }) => node.id);
}

/** Ищем только запрошенное имя через barrel-модули и локальные псевдонимы.
 * Неизвестная ветвь (undefined) может скрывать конфликт двух export *. */
function symbolResolver(imports: Imports) {
  const cache = new Map<string, string[] | undefined>();
  const active = new Set<string>();
  function exported(
    module: NodeModule | undefined,
    name: string,
    runtime = false,
  ): string[] | undefined {
    if (!module?.facts || module.file.incomplete) return;
    if (name === '*') return [module.file.id];
    const key = module.file.id + ':' + Number(runtime) + ':' + name;
    if (cache.has(key)) return cache.get(key);
    if (active.has(key) || active.size >= 64) return;
    active.add(key);
    const found = lookup(module, module.facts, name, runtime);
    active.delete(key);
    cache.set(key, found);
    return found;
  }
  function lookup(module: NodeModule, facts: TreeFacts, name: string, runtime: boolean) {
    if (module.file.language === 'python') return declarations(module, name);
    const destinations = imports.get(module.file.id)!;
    const direct = facts.exports.filter((item) => item.name === name);
    const options =
      direct.length || name === 'default'
        ? direct
        : facts.exports.filter((item) => item.name === '*');
    const ids = new Set<string>();
    for (const item of options) {
      if (runtime && item.typeOnly) continue;
      if (item.specifier) {
        const next = exported(
          destinations.get(item.specifier),
          item.name === '*' ? name : item.local,
          runtime,
        );
        if (!next) return;
        next.forEach((id) => ids.add(id));
        continue;
      }
      declarations(module, item.local).forEach((id) => ids.add(id));
      for (const binding of facts.bindings) {
        if (binding.local !== item.local || (runtime && binding.typeOnly)) continue;
        const next = exported(destinations.get(binding.specifier), binding.imported, runtime);
        if (!next) return;
        next.forEach((id) => ids.add(id));
      }
    }
    return [...ids];
  }
  return exported;
}

export function resolveReferences(
  modules: Map<string, NodeModule>,
  graph: DependencyGraph,
  { explicit: edges, snippets, usageLines, forwards, nodes }: NodeStructure,
): void {
  const { imports, names } = resolveImports(modules, graph, edges, snippets);
  const exported = symbolResolver(imports);
  const modulesByNode = new Map([...modules.values()].map((m) => [m.file.id, m]));
  const types = new Set(
    nodes
      .filter((n) => ['тип', 'интерфейс', 'класс', 'перечисление'].includes(n.kind))
      .map((n) => n.id),
  );
  for (const module of modules.values()) {
    const { file, facts } = module;
    if (!facts) continue;
    const destinations = imports.get(file.id)!;
    for (const item of facts.exports) {
      const ids =
        item.name === '*' && item.specifier
          ? exported(destinations.get(item.specifier), '*')
          : exported(module, item.name);
      edges.push({
        from: file.id,
        kind: 'exports',
        reference: item.name,
        local: item.local,
        ...(item.specifier && { specifier: item.specifier }),
        ...(item.typeOnly && { typeOnly: true }),
        line: item.line,
        ...target(ids ?? []),
      });
    }
    const visible = new Map<string, string[]>();
    const namespaces = new Map<string, NodeModule>();
    const typeOnly = new Set<string>();
    for (const binding of facts.bindings) {
      const destination = destinations.get(binding.specifier);
      const linked = exported(destination, binding.imported) ?? [];
      const record = names.get(binding);
      if (record?.status === 'resolved') {
        const symbol = target(linked);
        record.status = symbol.status;
        if (symbol.to) record.to = symbol.to;
      }
      const namespace = linked.length === 1 && modulesByNode.get(linked[0]);
      if (binding.typeOnly || !exported(destination, binding.imported, true)?.length)
        typeOnly.add(binding.local);
      if (namespace) {
        if (!typeOnly.has(binding.local) && binding.local !== '*')
          namespaces.set(binding.local, namespace);
      } else {
        visible.set(binding.local, [...(visible.get(binding.local) ?? []), ...linked]);
      }
    }
    for (const { node } of module.spans) {
      if (node.parentId === file.id && !node.incomplete && node.kind !== 'фрагмент') {
        namespaces.delete(node.name);
        visible.set(node.name, [...(visible.get(node.name) ?? []), node.id]);
      }
    }
    const calls = new Map<number, ExplicitRelation>();
    const transfers = new Map<ExplicitRelation, number[]>();
    for (const ref of facts.refs) {
      const { kind, reference, line } = ref;
      const from = enclosing(module, ref.offset);
      if (kind === 'uses' && (ref.shadowed || !visible.has(reference))) continue;
      let ids = ref.shadowed || from.incomplete ? [] : (visible.get(reference) ?? []);
      if (ref.typeOnly) ids = ids.filter((id) => types.has(id));
      else if (typeOnly.has(reference) && (kind === 'calls' || kind === 'uses')) ids = [];
      if (kind === 'calls') {
        const [base, member, nested] = reference.split('.');
        const namespace = namespaces.get(base);
        if (namespace && member && !nested && !ref.shadowed && !from.incomplete)
          ids = exported(namespace, member, true) ?? [];
      }
      if (
        kind === 'calls' &&
        reference.startsWith('this.') &&
        from.kind === 'метод' &&
        !from.incomplete &&
        !ref.shadowed
      ) {
        ids = module.spans
          .filter(
            ({ node }) =>
              node.parentId === from.parentId &&
              !node.incomplete &&
              node.name === reference.slice(5),
          )
          .map(({ node }) => node.id);
      }
      const edge = { from: from.id, kind, reference, line, ...target(ids) };
      edges.push(edge);
      if (edge.status !== 'resolved') continue;
      if (ref.usageLines?.length) usageLines.set(edge, ref.usageLines);
      if (kind === 'calls') calls.set(ref.offset, edge);
      if (ref.forwards?.length) transfers.set(edge, ref.forwards);
    }
    for (const [source, offsets] of transfers) {
      const consumers = offsets.flatMap((offset) => {
        const call = calls.get(offset);
        return call && call.from === source.from ? [call] : [];
      });
      if (consumers.length) forwards.set(source, consumers);
    }
  }
}
