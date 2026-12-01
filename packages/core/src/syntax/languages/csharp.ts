import type { SyntaxNode } from '../node';
import type { SyntaxImport } from '../types';

/**
 * C#.
 *
 * `using` приносит пространство имён, а не файл: `using System.Linq` не
 * указывает, где лежит код, и ребром графа стать не может. Форма `using`
 * сохранена отдельно, чтобы потребитель отличал её от импорта файла и не
 * считал доказанной зависимостью.
 */

export function csImports(node: SyntaxNode): SyntaxImport[] {
  if (node.type !== 'using_directive') return [];

  const name = node.namedChildren.find(
    (child) => child.type === 'qualified_name' || child.type === 'identifier',
  );
  const specifier = name?.text.replace(/\s+/g, '') ?? '';

  return specifier ? [{ specifier, form: 'using' }] : [];
}

export const csDecls = {
  namespace_declaration: { kind: 'пространство имён' as const, nameField: 'name', container: true },
  file_scoped_namespace_declaration: {
    kind: 'пространство имён' as const,
    nameField: 'name',
    container: true,
  },
  class_declaration: { kind: 'класс' as const, nameField: 'name', container: true },
  interface_declaration: { kind: 'интерфейс' as const, nameField: 'name', container: true },
  struct_declaration: { kind: 'структура' as const, nameField: 'name', container: true },
  record_declaration: { kind: 'запись' as const, nameField: 'name', container: true },
  record_struct_declaration: { kind: 'запись' as const, nameField: 'name', container: true },
  enum_declaration: { kind: 'перечисление' as const, nameField: 'name', container: true },
  delegate_declaration: { kind: 'делегат' as const, nameField: 'name' },
  method_declaration: { kind: 'метод' as const, nameField: 'name' },
  constructor_declaration: { kind: 'конструктор' as const, nameField: 'name' },
  property_declaration: { kind: 'свойство' as const, nameField: 'name' },
  field_declaration: { kind: 'поле' as const, via: 'variable_declarator' },
};
