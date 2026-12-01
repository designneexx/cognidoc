import type { SyntaxNode } from '../node';
import type { SyntaxImport } from '../types';

/**
 * PHP.
 *
 * `use` — не подгрузка файла, а ссылка на класс внутри автозагрузчика:
 * имя класса не даёт пути. `require`/`include` — реальное подключение файла,
 * и только оно может стать ребром графа.
 */

function includeTarget(node: SyntaxNode): string {
  const argument = node.namedChildren.find(
    (child) => child.type === 'string' || child.type === 'encapsed_string',
  );

  return (argument?.text ?? '').replace(/^['"]/, '').replace(/['"]$/, '').trim();
}

export function phpImports(node: SyntaxNode): SyntaxImport[] {
  if (
    node.type === 'include_expression' ||
    node.type === 'require_expression' ||
    node.type === 'include_once_expression' ||
    node.type === 'require_once_expression'
  ) {
    const specifier = includeTarget(node);

    return specifier ? [{ specifier, form: 'include' }] : [];
  }

  if (node.type === 'namespace_use_declaration') {
    const clause = node.namedChildren.find((child) => child.type === 'namespace_use_clause');
    const name = clause?.namedChildren.find(
      (child) => child.type === 'name' || child.type === 'qualified_name',
    );
    const specifier = name?.text.replace(/\s+/g, '') ?? '';

    return specifier ? [{ specifier, form: 'use' }] : [];
  }

  return [];
}

export const phpDecls = {
  class_declaration: { kind: 'класс' as const, nameField: 'name', container: true },
  interface_declaration: { kind: 'интерфейс' as const, nameField: 'name', container: true },
  trait_declaration: { kind: 'интерфейс' as const, nameField: 'name', container: true },
  enum_declaration: { kind: 'перечисление' as const, nameField: 'name', container: true },
  namespace_definition: { kind: 'пространство имён' as const, nameField: 'name', container: true },
  function_definition: { kind: 'функция' as const, nameField: 'name' },
  method_declaration: { kind: 'метод' as const, nameField: 'name' },
  property_declaration: { kind: 'свойство' as const, via: 'variable_name' },
};
