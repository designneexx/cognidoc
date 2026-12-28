import type { ExplicitRelation } from '@cognidoc/contracts';
import { SPECS } from '../../syntax/extract';
import { declOf, walk, type SyntaxNode } from '../../syntax/node';
import type { ParsedFile, SyntaxDecl, SyntaxImport } from '../../syntax/types';
import { recordDocstring } from './moduleContext';
import { numericFacts, type NumericFact } from './numericFacts';
import { recordTestCall, type TestCall } from './testCorpus';
import { resultUses } from './usage';

type Position = { offset: number; line: number };
type Reference = Position & {
  kind: Extract<ExplicitRelation['kind'], 'calls' | 'uses' | 'extends' | 'implements'>;
  reference: string;
  shadowed?: boolean;
  usageLines?: number[];
  forwards?: number[];
  typeOnly?: boolean;
};
type Binding = {
  local: string;
  imported: string;
  specifier: string;
  offset: number;
  typeOnly?: boolean;
};
type ImportedName = Pick<Binding, 'imported' | 'local'>;
export type TreeFacts = {
  imports: (SyntaxImport & Position & { requireNames?: ImportedName[] })[];
  bindings: Binding[];
  exports: { name: string; local: string; line: number; specifier?: string; typeOnly?: boolean }[];
  moduleSyntax: { from: number; to: number }[];
  refs: Reference[];
  extra: SyntaxDecl[];
  statements: { from: number; to: number }[];
  testCalls?: TestCall[];
  arithmetic?: NumericFact[];
  /** Все комментарии, включая соседние с кодом и документацию Python. */
  commentSpans: { from: number; to: number }[];
  comments?: { fromLine: number; toLine: number }[];
  docstrings?: { ownerLine: number; fromLine: number; toLine: number; text: string }[];
};

function position(node: SyntaxNode): Position {
  return { offset: node.startIndex, line: node.startPosition.row + 1 };
}

function aliases(node: SyntaxNode): { original: string; alias: string } {
  const original = node.childForFieldName('name')?.text ?? node.text;
  return { original, alias: node.childForFieldName('alias')?.text ?? original };
}

function jsModule(node: SyntaxNode, specifier: string | undefined, facts: TreeFacts): void {
  const offset = node.startIndex;
  const typeOnly = node.child(1)?.type === 'type';
  if (node.type === 'import_statement' && specifier) {
    walk(node, (item) => {
      if (item.type === 'import_specifier') {
        const { original, alias } = aliases(item);
        facts.bindings.push({
          imported: original,
          local: alias,
          specifier,
          offset,
          ...((typeOnly || item.child(0)?.type === 'type') && { typeOnly: true }),
        });
      } else if (
        item.type === 'identifier' &&
        (item.parent?.type === 'import_clause' || item.parent?.type === 'namespace_import')
      ) {
        facts.bindings.push({
          imported: item.parent.type === 'namespace_import' ? '*' : 'default',
          local: item.text,
          specifier,
          offset,
          ...(typeOnly && { typeOnly: true }),
        });
      }
    });
  }
  if (node.type !== 'export_statement') return;
  const line = node.startPosition.row + 1;
  const clause = node.namedChildren.find((child) => child.type === 'export_clause');
  if (clause) {
    for (const item of clause.namedChildren.filter((child) => child.type === 'export_specifier')) {
      const { original, alias } = aliases(item);
      facts.exports.push({
        name: alias,
        local: original,
        specifier,
        line,
        ...((typeOnly || item.child(0)?.type === 'type') && { typeOnly: true }),
      });
    }
    return;
  }
  if (specifier) {
    const namespace = node.namedChildren.find((child) => child.type === 'namespace_export');
    facts.exports.push({
      name: namespace?.namedChildren[0]?.text ?? '*',
      local: '*',
      specifier,
      line,
      ...(typeOnly && { typeOnly: true }),
    });
    return;
  }
  const declaration = node.childForFieldName('declaration') ?? node.childForFieldName('value');
  if (!declaration) return;
  if (
    node.child(1)?.type === 'default' &&
    declaration.type !== 'identifier' &&
    !declaration.childForFieldName('name')
  ) {
    // Факт экспорта есть, но вычисляемое значение не ссылается на известную декларацию.
    facts.exports.push({ name: 'default', local: 'default', line });
    return;
  }
  const members = declaration.namedChildren.filter((child) => child.type === 'variable_declarator');
  for (const member of members.length ? members : [declaration]) {
    const name = member.type === 'identifier' ? member : member.childForFieldName('name');
    if (!name) continue;
    const local = name.text;
    facts.exports.push({
      name: node.child(1)?.type === 'default' ? 'default' : local,
      local,
      line,
      ...(['interface_declaration', 'type_alias_declaration'].includes(declaration.type) && {
        typeOnly: true,
      }),
    });
  }
}

/** Модульное присваивание Python не входит в общий перечень деклараций Tree-sitter. */
function pythonModule(node: SyntaxNode, content: string, facts: TreeFacts): void {
  if (node.type === 'import_from_statement' || node.type === 'import_statement') {
    const name = node.childForFieldName('module_name');
    if (!name && node.type === 'import_from_statement') return;
    for (const child of node.namedChildren) {
      if (
        child.startIndex === name?.startIndex ||
        !['dotted_name', 'aliased_import', 'wildcard_import'].includes(child.type)
      )
        continue;
      const { original, alias } = aliases(child);
      facts.bindings.push({
        imported: name ? original : '*',
        local: alias,
        specifier: name?.text ?? original,
        offset: node.startIndex,
      });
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

function markShadow(
  node: SyntaxNode,
  statement: SyntaxNode,
  names: Set<string>,
  shadow: ReturnType<typeof resultUses>['shadow'],
): void {
  let binding: SyntaxNode | null = null;
  if (node.type === 'type_parameter') {
    const parameter = node.childForFieldName('name');
    if (parameter) names.add(parameter.text);
  }
  if (
    [
      'assignment_expression',
      'augmented_assignment_expression',
      'augmented_assignment',
      'update_expression',
    ].includes(node.type)
  ) {
    const target = node.childForFieldName(node.type === 'update_expression' ? 'argument' : 'left');
    if (target?.type === 'identifier') shadow(target.text, node);
  }
  if (['formal_parameters', 'parameters', 'lambda_parameters'].includes(node.type)) binding = node;
  if (node.type === 'for_in_statement' || node.type === 'for_statement')
    binding = node.childForFieldName('left');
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
      if (item.type === 'identifier' || item.type === 'shorthand_property_identifier_pattern') {
        names.add(item.text);
        shadow(item.text, node);
      }
    });
}

function referenceOf(node: SyntaxNode, python: boolean): Reference | undefined {
  const parent = node.parent;
  if (!parent) return;
  if (node.type === 'type_identifier') {
    // Имя типа в аннотации, включая Foo в Foo<T>. Исключаем определения,
    // квалифицированные имена и уже учтённые extends/implements.
    const generic =
      parent.type === 'generic_type' &&
      parent.childForFieldName('name')?.startIndex === node.startIndex;
    const container = generic ? parent.parent : parent;
    if (
      (!generic && parent.childForFieldName('name')?.startIndex === node.startIndex) ||
      !container ||
      [
        'extends_clause',
        'implements_clause',
        'extends_type_clause',
        'nested_type_identifier',
      ].includes(container.type)
    )
      return;
    return { kind: 'uses', reference: node.text, typeOnly: true, ...position(node) };
  }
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

/** Только присваивание require со строковым аргументом. Вычисления, вызовы
 * и значения по умолчанию в деструктуризации могут иметь собственный эффект. */
function requireNames(statement: SyntaxNode): ImportedName[] | undefined {
  if (
    statement.hasError ||
    !['lexical_declaration', 'variable_declaration'].includes(statement.type)
  )
    return;
  const members = statement.namedChildren.filter((child) => child.type === 'variable_declarator');
  if (members.length !== 1) return;
  const value = members[0].childForFieldName('value');
  const name = members[0].childForFieldName('name');
  if (
    !value ||
    !name ||
    value.type !== 'call_expression' ||
    value.childForFieldName('function')?.text !== 'require'
  )
    return;
  const args = value.childForFieldName('arguments')?.namedChildren;
  if (args?.length !== 1 || args[0].type !== 'string') return;
  if (name.type === 'identifier') return [{ imported: '*', local: name.text }];
  if (name.type !== 'object_pattern') return;
  const names: ImportedName[] = [];
  for (const item of name.namedChildren) {
    if (item.type === 'shorthand_property_identifier_pattern') {
      names.push({ imported: item.text, local: item.text });
    } else {
      const key = item.childForFieldName('key');
      const alias = item.childForFieldName('value');
      if (key?.type !== 'property_identifier' || alias?.type !== 'identifier') return;
      names.push({ imported: key.text, local: alias.text });
    }
  }
  return names.length ? names : undefined;
}

/** Декларация с export и вычисляемый default остаются самостоятельным кодом. */
function moduleStatement(node: SyntaxNode, imports: SyntaxImport[]): boolean {
  if (node.hasError) return false;
  if (node.type === 'export_statement') {
    return (
      !!imports.length ||
      node.namedChildren.some((child) => child.type === 'export_clause') ||
      node.childForFieldName('value')?.type === 'identifier'
    );
  }
  return (
    node.type === 'import_declaration' ||
    imports.some(({ form }) => ['static', 'using', 'use', 'mod', 'reexport'].includes(form))
  );
}

/** На выходе — только координаты и ограниченные факты. Дерево не удерживается в индексе. */
export function treeFacts(root: SyntaxNode, parsed: ParsedFile, content: string): TreeFacts {
  const facts: TreeFacts = {
    imports: [],
    bindings: [],
    exports: [],
    moduleSyntax: [],
    refs: [],
    extra: [],
    statements: [],
    commentSpans: [],
  };
  const language = parsed.language!;
  const python = language === 'python';
  const js = ['typescript', 'javascript', 'tsx'].includes(language);
  if (js && parsed.status === 'ok') {
    const arithmetic = numericFacts(root, content);
    if (arithmetic.length) facts.arithmetic = arithmetic;
  }
  const commonJs = js && !parsed.decls.some((decl) => !decl.nested && decl.name === 'require');
  let startOfGroup = 0;
  let moduleOnly = false;
  for (const statement of root.namedChildren) {
    const uses = resultUses();
    const imports = SPECS[language].imports(statement);
    const imported = commonJs ? requireNames(statement) : undefined;
    const structural = !!imported || moduleStatement(statement, imports);
    if (structural) moduleOnly = true;
    else if (
      !['comment', 'line_comment', 'block_comment', 'empty_statement', 'hash_bang_line'].includes(
        statement.type,
      )
    ) {
      if (moduleOnly) facts.moduleSyntax.push({ from: startOfGroup, to: statement.startIndex });
      moduleOnly = false;
      startOfGroup = statement.endIndex;
    }
    if (js) jsModule(statement, imports[0]?.specifier, facts);
    if (python) pythonModule(statement, content, facts);
    const scope = new Set<string>();
    const first = facts.refs.length;
    walk(statement, (node) => {
      if (node.type === 'hash_bang_line')
        facts.commentSpans.push({ from: node.startIndex, to: node.endIndex });
      if (
        node.type === 'comment' ||
        node.type === 'line_comment' ||
        node.type === 'block_comment'
      ) {
        facts.commentSpans.push({ from: node.startIndex, to: node.endIndex });
        const start = content.lastIndexOf('\n', node.startIndex - 1) + 1;
        const end = content.indexOf('\n', node.endIndex);
        if (
          !content.slice(start, node.startIndex).trim() &&
          !content.slice(node.endIndex, end < 0 ? undefined : end).trim()
        )
          (facts.comments ??= []).push({
            fromLine: node.startPosition.row + 1,
            toLine: node.endPosition.row + 1,
          });
      }
      if (python) recordDocstring(node, facts);
      if (js && node.type === 'call_expression') recordTestCall(node, facts);
      const sites = SPECS[language].imports(node);
      for (const item of sites)
        facts.imports.push({
          ...item,
          ...position(node),
          ...(item.form === 'require' && imported && { requireNames: imported }),
        });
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
      if ((!js && !python) || node.hasError || structural || statement.type.startsWith('import_'))
        return;
      markShadow(node, statement, scope, uses.shadow);
      addBases(node, facts);
      const reference = referenceOf(node, python);
      if (reference) {
        uses.observe(node, reference);
        facts.refs.push(reference);
      }
    });
    // Затенение проверяем консервативно во всём объявлении, включая локальные замыкания.
    for (let i = first; i < facts.refs.length; i++) {
      const ref = facts.refs[i]!;
      if (scope.has(ref.reference.split('.', 1)[0]) || statement.hasError) ref.shadowed = true;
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
  if (moduleOnly) facts.moduleSyntax.push({ from: startOfGroup, to: content.length });
  return facts;
}
