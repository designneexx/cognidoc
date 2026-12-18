import type { ExplicitRelation } from '@cognidoc/contracts';
import { SPECS } from '../../syntax/extract';
import { declOf, walk, type SyntaxNode } from '../../syntax/node';
import type { ParsedFile, SyntaxDecl, SyntaxImport } from '../../syntax/types';

type Position = { offset: number; line: number };
type Reference = Position & {
  kind: Extract<ExplicitRelation['kind'], 'calls' | 'uses' | 'extends' | 'implements'>;
  reference: string;
  shadowed?: boolean;
};
type Binding = { local: string; imported: string; specifier: string };
export type TreeFacts = {
  imports: (SyntaxImport & Position)[];
  bindings: Binding[];
  exports: { name: string; local: string; line: number; specifier?: string }[];
  refs: Reference[];
  extra: SyntaxDecl[];
  statements: { from: number; to: number }[];
};

function position(node: SyntaxNode): Position {
  return { offset: node.startIndex, line: node.startPosition.row + 1 };
}

function aliases(node: SyntaxNode): { original: string; alias: string } {
  const original = node.childForFieldName('name')?.text ?? node.text;
  return { original, alias: node.childForFieldName('alias')?.text ?? original };
}

function jsModule(node: SyntaxNode, specifier: string | undefined, facts: TreeFacts): void {
  if (node.type === 'import_statement' && specifier) {
    walk(node, (item) => {
      if (item.type === 'import_specifier') {
        const { original, alias } = aliases(item);
        facts.bindings.push({ imported: original, local: alias, specifier });
      } else if (item.type === 'identifier' && item.parent?.type === 'import_clause') {
        facts.bindings.push({ imported: 'default', local: item.text, specifier });
      }
    });
  }
  if (node.type !== 'export_statement') return;
  const line = node.startPosition.row + 1;
  const clause = node.namedChildren.find((child) => child.type === 'export_clause');
  if (clause) {
    for (const item of clause.namedChildren.filter((child) => child.type === 'export_specifier')) {
      const { original, alias } = aliases(item);
      facts.exports.push({ name: alias, local: original, specifier, line });
    }
    return;
  }
  const declaration = node.childForFieldName('declaration') ?? node.childForFieldName('value');
  if (!declaration) return;
  const members = declaration.namedChildren.filter((child) => child.type === 'variable_declarator');
  for (const member of members.length ? members : [declaration]) {
    const name = member.type === 'identifier' ? member : member.childForFieldName('name');
    if (!name) continue;
    const local = name.text;
    facts.exports.push({
      name: node.child(1)?.type === 'default' ? 'default' : local,
      local,
      line,
    });
  }
}

/** Модульное присваивание Python не входит в общий перечень деклараций Tree-sitter. */
function pythonModule(node: SyntaxNode, content: string, facts: TreeFacts): void {
  if (node.type === 'import_from_statement') {
    const name = node.childForFieldName('module_name');
    if (!name) return;
    for (const child of node.namedChildren) {
      if (
        child.startIndex === name.startIndex ||
        !['dotted_name', 'aliased_import'].includes(child.type)
      )
        continue;
      const { original, alias } = aliases(child);
      facts.bindings.push({ imported: original, local: alias, specifier: name.text });
    }
  }
  const assignment = node.namedChildren[0];
  if (node.type !== 'expression_statement' || assignment?.type !== 'assignment') return;
  const left = assignment.childForFieldName('left');
  if (left?.type !== 'identifier') return;
  facts.extra.push(
    declOf(assignment, content, {
      name: left.text,
      kind: /^[A-Z_][A-Z0-9_]*$/.test(left.text) ? 'константа' : 'переменная',
      nested: false,
      incomplete: assignment.hasError,
    }),
  );
}

function addBases(node: SyntaxNode, facts: TreeFacts): void {
  const implementsClause = node.type === 'implements_clause';
  const pythonBases = node.type === 'argument_list' && node.parent?.type === 'class_definition';
  if (
    !implementsClause &&
    !pythonBases &&
    node.type !== 'extends_clause' &&
    node.type !== 'extends_type_clause'
  )
    return;
  for (const child of node.namedChildren) {
    const base = child.type === 'generic_type' ? child.childForFieldName('name') : child;
    if (base && ['identifier', 'type_identifier'].includes(base.type)) {
      facts.refs.push({
        kind: implementsClause ? 'implements' : 'extends',
        reference: base.text,
        ...position(base),
      });
    }
  }
}

function markShadow(node: SyntaxNode, statement: SyntaxNode, names: Set<string>): void {
  let binding: SyntaxNode | null = null;
  if (['formal_parameters', 'parameters'].includes(node.type)) binding = node;
  if (node.type === 'arrow_function') binding = node.childForFieldName('parameter');
  if (node.type === 'catch_clause') binding = node.childForFieldName('parameter');
  if (
    node.type === 'variable_declarator' &&
    node.parent?.startIndex !== statement.startIndex &&
    node.parent?.parent?.type !== 'export_statement'
  )
    binding = node.childForFieldName('name');
  if (node.type === 'assignment' && node.parent?.startIndex !== statement.startIndex)
    binding = node.childForFieldName('left');
  if (
    [
      'function_declaration',
      'function_definition',
      'class_definition',
      'class_declaration',
    ].includes(node.type) &&
    node.startIndex !== statement.startIndex &&
    node.parent?.type !== 'export_statement'
  )
    binding = node.childForFieldName('name');
  if (binding)
    walk(binding, (item) => {
      if (item.type === 'identifier' || item.type === 'shorthand_property_identifier_pattern')
        names.add(item.text);
    });
}

function referenceOf(node: SyntaxNode, python: boolean): Reference | undefined {
  const parent = node.parent;
  if (!parent) return;
  const call = python ? 'call' : 'call_expression';
  if (node.type === call || node.type === 'new_expression') {
    const name = node.childForFieldName(node.type === call ? 'function' : 'constructor');
    if (!name || !['identifier', 'member_expression', 'attribute'].includes(name.type)) return;
    return { kind: 'calls', reference: name.text.slice(0, 160), ...position(name) };
  }
  if (node.type !== 'identifier' && node.type !== 'shorthand_property_identifier') return;
  if (
    parent.childForFieldName('name')?.startIndex === node.startIndex ||
    parent.childForFieldName('function')?.startIndex === node.startIndex ||
    parent.childForFieldName('constructor')?.startIndex === node.startIndex ||
    parent.childForFieldName('attribute')?.startIndex === node.startIndex ||
    (parent.childForFieldName('left')?.startIndex === node.startIndex &&
      parent.type === 'assignment') ||
    parent.type === 'extends_clause' ||
    parent.type === 'export_specifier' ||
    (parent.type === 'argument_list' && parent.parent?.type === 'class_definition')
  )
    return;
  return { kind: 'uses', reference: node.text, ...position(node) };
}

/** На выходе — только координаты и имена. Нативное дерево не удерживается в индексе. */
export function treeFacts(root: SyntaxNode, parsed: ParsedFile, content: string): TreeFacts {
  const facts: TreeFacts = {
    imports: [],
    bindings: [],
    exports: [],
    refs: [],
    extra: [],
    statements: [],
  };
  const language = parsed.language!;
  const python = language === 'python';
  const js = ['typescript', 'javascript', 'tsx'].includes(language);
  for (const statement of root.namedChildren) {
    const imports = SPECS[language].imports(statement);
    if (js) jsModule(statement, imports[0]?.specifier, facts);
    if (python) pythonModule(statement, content, facts);
    const scope = new Set<string>();
    const first = facts.refs.length;
    walk(statement, (node) => {
      const sites = SPECS[language].imports(node);
      for (const item of sites) facts.imports.push({ ...item, ...position(node) });
      // У вычисляемого import(expr) нет строкового спецификатора для importGraph.
      if (
        js &&
        node.type === 'call_expression' &&
        !sites.length &&
        node.childForFieldName('function')?.type === 'import' &&
        !node.hasError
      ) {
        facts.imports.push({
          form: 'dynamic',
          specifier: node.text.slice(0, 160),
          ...position(node),
        });
      }
      if ((!js && !python) || node.hasError || statement.type.startsWith('import_')) return;
      markShadow(node, statement, scope);
      addBases(node, facts);
      const reference = referenceOf(node, python);
      if (reference) facts.refs.push(reference);
    });
    // Затенение проверяем консервативно во всём объявлении, включая локальные замыкания.
    for (let i = first; i < facts.refs.length; i++) {
      const ref = facts.refs[i]!;
      if (scope.has(ref.reference) || statement.hasError) ref.shadowed = true;
    }
    if (
      (js || python) &&
      ![
        'comment',
        'import_statement',
        'import_from_statement',
        'empty_statement',
        'hash_bang_line',
      ].includes(statement.type)
    ) {
      facts.statements.push({ from: statement.startIndex, to: statement.endIndex });
    }
  }
  return facts;
}
