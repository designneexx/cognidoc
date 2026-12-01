import type { SyntaxNode } from '../node';
import type { SyntaxImport } from '../types';

/**
 * JavaScript и TypeScript.
 *
 * Одна грамматика на оба языка и отдельная на TSX: в TSX `<T>` в начале
 * выражения — это JSX, а не приведение типа, и разбирать его грамматикой
 * TypeScript значит получить мусорное дерево. Поэтому расширение выбирает
 * грамматику, а не «первую попавшуюся».
 */

/** Строковый литерал без кавычек: спецификатор импорта лежит именно в нём. */
export function stringValue(node: SyntaxNode | null): string {
  if (!node) return '';

  return node.text
    .replace(/^['"`]/, '')
    .replace(/['"`]$/, '')
    .trim();
}

/** Аргумент вызова, если это строка: `require('./x')`, `import('./y')`. */
function callSpecifier(node: SyntaxNode): string {
  const args = node.childForFieldName('arguments');
  const first = args?.namedChildren[0];

  return first && first.type === 'string' ? stringValue(first) : '';
}

function callee(node: SyntaxNode): string {
  const fn = node.childForFieldName('function');
  if (!fn) return '';

  return fn.type === 'identifier' ? fn.text : fn.type === 'import' ? 'import' : '';
}

export function jsImports(node: SyntaxNode): SyntaxImport[] {
  const found: SyntaxImport[] = [];

  if (node.type === 'import_statement') {
    const specifier = stringValue(node.childForFieldName('source'));
    if (specifier) found.push({ specifier, form: 'static' });
  }

  if (node.type === 'export_statement') {
    const specifier = stringValue(node.childForFieldName('source'));
    if (specifier) found.push({ specifier, form: 'reexport' });
  }

  if (node.type === 'call_expression') {
    const name = callee(node);
    const specifier = callSpecifier(node);
    if (specifier && name === 'require') found.push({ specifier, form: 'require' });
    // `import('./x')` вычисляется во время работы: цель не доказана статически.
    if (specifier && name === 'import') found.push({ specifier, form: 'dynamic' });
  }

  return found;
}

/** Объявления: ключ — тип узла, значение — вид и откуда брать имя. */
export const jsDecls = {
  function_declaration: { kind: 'функция' as const, nameField: 'name' },
  generator_function_declaration: { kind: 'функция' as const, nameField: 'name' },
  function_signature: { kind: 'функция' as const, nameField: 'name' },
  class_declaration: { kind: 'класс' as const, nameField: 'name', container: true },
  abstract_class_declaration: { kind: 'класс' as const, nameField: 'name', container: true },
  interface_declaration: { kind: 'интерфейс' as const, nameField: 'name', container: true },
  type_alias_declaration: { kind: 'тип' as const, nameField: 'name' },
  enum_declaration: { kind: 'перечисление' as const, nameField: 'name', container: true },
  internal_module: { kind: 'пространство имён' as const, nameField: 'name', container: true },
  method_definition: { kind: 'метод' as const, nameField: 'name' },
  public_field_definition: { kind: 'свойство' as const, nameField: 'name' },
  property_signature: { kind: 'свойство' as const, nameField: 'name' },
};

/** `const f = () => {}` — функция, а не константа; вид зависит от значения. */
export function jsVariableKind(
  node: SyntaxNode,
  parentType: string,
): 'функция' | 'константа' | 'переменная' {
  const value = node.childForFieldName('value');
  const callable = value?.type === 'arrow_function' || value?.type === 'function_expression';

  if (callable) return 'функция';
  if (parentType === 'lexical_declaration' && node.parent?.text.trimStart().startsWith('const')) {
    return 'константа';
  }

  return 'переменная';
}
