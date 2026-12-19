import type { AtomicNode, ExplicitRelation } from '@cognidoc/contracts';
import type { SyntaxNode } from '../../syntax/node';
import type { TreeFacts } from './adapters';
import type { Context } from './context';

type Site = TreeFacts['refs'][number];
type Binding = { site: Site; until: number; after: number };

const MAX_LINES = 4;
const MAX_CHARS = 260;

function remember(site: Site, node: SyntaxNode): void {
  const line = node.startPosition.row + 1;
  if (site.line === line || site.usageLines?.includes(line)) return;
  const lines = (site.usageLines ??= []);
  if (lines.length < MAX_LINES - 1) lines.push(line);
}

/** При передаче аргумента на отдельной строке сохраняем и место вызова потребителя. */
function enclosingUse(site: Site, expression: SyntaxNode): void {
  const parent = expression.parent;
  if (!parent) return;
  if (parent.type === 'arguments' || parent.type === 'argument_list') {
    const call = parent.parent;
    const consumer = call?.childForFieldName('function') ?? call?.childForFieldName('constructor');
    if (consumer) {
      remember(site, consumer);
      // Сравнения строк недостаточно, в одной строке бывает несколько вызовов.
      const line = consumer.startPosition.row + 1;
      if (site.line === line || site.usageLines?.includes(line)) {
        const forwards = (site.forwards ??= []);
        if (forwards.length < MAX_LINES && !forwards.includes(consumer.startIndex))
          forwards.push(consumer.startIndex);
      }
    }
  } else if (parent.type === 'return_statement' || parent.type === 'throw_statement') {
    remember(site, parent);
  }
}

function scopeEnd(node: SyntaxNode): number {
  let current = node.parent;
  while (current) {
    if (['statement_block', 'block', 'for_statement', 'for_in_statement'].includes(current.type))
      return current.endIndex;
    current = current.parent;
  }
  return node.endIndex;
}

/**
 * Один проход Tree-sitter по объявлению. Следим только за простыми локальными
 * присваиваниями. Чтение результата в замыкании учитывается, пока его имя не
 * перекрыто. В снимке сохраняются только координаты чтений и вызовов.
 */
export function resultUses(): {
  shadow(name: string, node: SyntaxNode): void;
  observe(node: SyntaxNode, site: Site): void;
} {
  const bindings = new Map<string, Binding[]>();

  function current(name: string, offset: number) {
    const stack = bindings.get(name);
    while (stack?.length && stack[stack.length - 1].until <= offset) stack.pop();
    return stack?.at(-1);
  }

  function shadow(name: string, node: SyntaxNode) {
    const active = current(name, node.startIndex);
    if (!active) return;
    if (
      [
        'assignment',
        'assignment_expression',
        'for_statement',
        'augmented_assignment',
        'augmented_assignment_expression',
        'update_expression',
      ].includes(node.type) ||
      (node.type === 'for_in_statement' &&
        !['const', 'let'].includes(node.childForFieldName('kind')?.text ?? ''))
    ) {
      // После записи, в том числе условной, исходное значение больше не гарантировано.
      bindings.delete(name);
      return;
    }
    const until =
      node.type === 'variable_declarator'
        ? scopeEnd(node)
        : ['formal_parameters', 'parameters', 'lambda_parameters'].includes(node.type)
          ? node.parent?.endIndex
          : node.endIndex;
    if (until) active.after = Math.max(active.after, until);
  }

  function observe(node: SyntaxNode, site: Site) {
    if (site.typeOnly) return;

    let expression = node;
    while (
      expression.parent &&
      [
        'await_expression',
        'await',
        'parenthesized_expression',
        'as_expression',
        'non_null_expression',
      ].includes(expression.parent.type)
    )
      expression = expression.parent;
    enclosingUse(site, expression);
    let origin = site;
    const active = current(site.reference, node.startIndex);
    if (active && node.startIndex >= active.after) {
      remember(active.site, node);
      if (site.kind === 'uses') {
        enclosingUse(active.site, expression);
        // Только прямое присваивание идентификатора сохраняет тот же источник.
        if (expression === node) origin = active.site;
      }
    }

    const parent = expression.parent;
    if (!parent) return;
    const declaration = parent.type === 'variable_declarator';
    if (!declaration && parent.type !== 'assignment' && parent.type !== 'assignment_expression')
      return;
    if (!declaration && !['statement_block', 'block'].includes(parent.parent?.parent?.type ?? ''))
      return;
    if (
      parent.childForFieldName(declaration ? 'value' : 'right')?.startIndex !==
      expression.startIndex
    )
      return;
    const name = parent.childForFieldName(declaration ? 'name' : 'left');
    if (name?.type !== 'identifier') return;
    remember(origin, name);
    const stack = bindings.get(name.text) ?? [];
    stack.push({ site: origin, after: parent.endIndex, until: scopeEnd(parent) });
    bindings.set(name.text, stack);
  }

  return { observe, shadow };
}

/** Прямая цитата в месте ребра, затем строки, где видно обращение с результатом. */
export function usageContext(
  edge: ExplicitRelation,
  caller: AtomicNode,
  ctx: Context,
): { line: number; text: string }[] {
  if (edge.from !== caller.id || edge.kind === 'contains') return [];
  const lines = ctx.rows(caller.id);
  const extra = edge.status === 'resolved' && edge.to ? (ctx.usageLines?.get(edge) ?? []) : [];
  const result: { line: number; text: string }[] = [];
  for (const line of [edge.line, ...[...extra].sort((a, b) => a - b)]) {
    const text = lines[line - caller.fromLine]?.trim();
    if (!text || line > caller.toLine) continue;
    const reference =
      line === edge.line
        ? edge.reference
        : ctx.forwards?.get(edge)?.find((call) => call.line === line)?.reference;
    const focus = reference ? text.indexOf(reference) : 0;
    const start = Math.max(0, focus - 80);
    result.push({ line, text: text.slice(start, start + MAX_CHARS) });
    if (result.length === MAX_LINES) break;
  }
  return result;
}
