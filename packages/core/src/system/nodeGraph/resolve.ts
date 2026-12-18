import type { AtomicNode, ExplicitRelation } from '@cognidoc/contracts';
import type { DependencyGraph } from '../../types';
import type { TreeFacts } from './adapters';
import { moduleTargets } from './resolveImports';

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

function resolveImports(
  modules: Map<string, NodeModule>,
  graph: DependencyGraph,
  edges: ExplicitRelation[],
  snippets: Map<string, string>,
): Imports {
  const lookup = moduleTargets(modules, snippets);
  const bySource = new Map<string, Map<string, (typeof graph.edges)[number]>>();
  for (const edge of graph.edges) {
    const list = bySource.get(edge.from) ?? new Map<string, typeof edge>();
    list.set(edge.specifier, edge);
    bySource.set(edge.from, list);
  }
  const imports: Imports = new Map();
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
    for (const site of facts.imports) {
      const { line, specifier, form } = site;
      const edge = bySpecifier?.get(specifier);
      const { candidates, confirmed, ambiguous } = lookup(module, site, edge);
      const from =
        form === 'dynamic' || form === 'require' ? enclosing(module, site.offset).id : file.id;
      const record = { from, kind: 'imports' as const, form, reference: specifier, line };
      const destination = edge && modules.get(edge.to);
      if (confirmed && destination && !file.incomplete) {
        edges.push({ ...record, to: destination.file.id, status: 'resolved' });
        bindings.set(specifier, destination);
        continue;
      }
      const external = edge?.status === 'external' && !candidates.length;
      edges.push({
        ...record,
        status: ambiguous ? 'ambiguous' : external ? 'external' : 'unresolved',
        ...(candidates.length ? { candidates } : {}),
      });
    }
  }
  return imports;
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

/** ES-экспорты и именованные реэкспорты. Цикл не даёт дополнительного подтверждения. */
function exported(
  module: NodeModule | undefined,
  name: string,
  imports: Imports,
  seen = new Set<string>(),
): string[] {
  if (!module?.facts || module.file.incomplete) return [];
  if (module.file.language === 'python') return declarations(module, name);
  const key = JSON.stringify([module.file.id, name]);
  if (seen.has(key) || seen.size >= 64) return [];
  seen.add(key);
  const destinations = imports.get(module.file.id)!;
  return module.facts.exports
    .filter((item) => item.name === name)
    .flatMap((item) => {
      if (item.specifier)
        return exported(destinations.get(item.specifier), item.local, imports, seen);
      return declarations(module, item.local);
    });
}

export function resolveReferences(
  modules: Map<string, NodeModule>,
  graph: DependencyGraph,
  edges: ExplicitRelation[],
  snippets: Map<string, string>,
): void {
  const imports = resolveImports(modules, graph, edges, snippets);
  for (const module of modules.values()) {
    const { file, facts } = module;
    if (!facts) continue;
    const destinations = imports.get(file.id)!;
    for (const item of facts.exports) {
      const ids = item.specifier
        ? exported(destinations.get(item.specifier), item.local, imports)
        : declarations(module, item.local);
      edges.push({
        from: file.id,
        kind: 'exports',
        reference: item.name,
        line: item.line,
        ...target(ids),
      });
    }
    const visible = new Map<string, string[]>();
    for (const binding of facts.bindings) {
      const destination = destinations.get(binding.specifier);
      const linked = exported(destination, binding.imported, imports);
      visible.set(binding.local, [...(visible.get(binding.local) ?? []), ...linked]);
    }
    for (const { node } of module.spans) {
      if (node.parentId === file.id && !node.incomplete && node.kind !== 'фрагмент')
        visible.set(node.name, [...(visible.get(node.name) ?? []), node.id]);
    }
    for (const ref of facts.refs) {
      const { kind, reference, line } = ref;
      const from = enclosing(module, ref.offset);
      if (kind === 'uses' && (ref.shadowed || !visible.has(reference))) continue;
      let ids = ref.shadowed || from.incomplete ? [] : (visible.get(reference) ?? []);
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
      edges.push({ from: from.id, kind, reference, line, ...target(ids) });
    }
  }
}
