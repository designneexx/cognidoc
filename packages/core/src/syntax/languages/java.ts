import type { SyntaxNode } from '../node';
import type { SyntaxImport } from '../types';

/**
 * Java.
 *
 * Импортируется имя (`import a.b.C;`) или всё содержимое пакета (`import a.b.*`).
 * Второе — не файл, а набор; путь к файлу из него не выводится, поэтому
 * разбор путей оставляет его в нерезолвленных, а не подставляет первый
 * попавшийся файл.
 */

function dotted(node: SyntaxNode | null): string {
  if (!node) return '';

  return node.text.replace(/\s+/g, '').replace(/;$/, '');
}

export function javaImports(node: SyntaxNode): SyntaxImport[] {
  if (node.type !== 'import_declaration') return [];
  const specifier = dotted(node.namedChildren.find((child) => child.type !== 'asterisk') ?? null);

  return specifier ? [{ specifier, form: 'static' }] : [];
}

export const javaDecls = {
  class_declaration: { kind: 'класс' as const, nameField: 'name', container: true },
  interface_declaration: { kind: 'интерфейс' as const, nameField: 'name', container: true },
  enum_declaration: { kind: 'перечисление' as const, nameField: 'name', container: true },
  record_declaration: { kind: 'запись' as const, nameField: 'name', container: true },
  annotation_type_declaration: { kind: 'интерфейс' as const, nameField: 'name', container: true },
  method_declaration: { kind: 'метод' as const, nameField: 'name' },
  constructor_declaration: { kind: 'конструктор' as const, nameField: 'name' },
  field_declaration: { kind: 'поле' as const, via: 'variable_declarator' },
};
