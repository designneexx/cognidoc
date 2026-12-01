import type { SyntaxNode } from '../node';
import type { SyntaxImport } from '../types';

/**
 * Ruby.
 *
 * `require_relative` — путь от текущего файла, `require` — имя гема или
 * загрузочного пути. Различать их обязательно: первое разрешается и даёт
 * ребро, второе почти всегда внешнее и в граф не попадает.
 */

function argumentOf(node: SyntaxNode): string {
  const argument = node.namedChildren.find(
    (child) => child.type === 'string' || child.type === 'argument_list',
  );
  const text =
    argument?.type === 'argument_list'
      ? (argument.namedChildren[0]?.text ?? '')
      : (argument?.text ?? '');

  return text.replace(/^['"]/, '').replace(/['"]$/, '').trim();
}

export function rubyImports(node: SyntaxNode): SyntaxImport[] {
  if (node.type !== 'call') return [];

  const method = node.childForFieldName('method');
  const name = method?.text ?? '';
  if (name !== 'require' && name !== 'require_relative') return [];

  const specifier = argumentOf(node);
  if (!specifier) return [];

  return [{ specifier, form: name === 'require_relative' ? 'static' : 'use' }];
}

export const rubyDecls = {
  class: { kind: 'класс' as const, nameField: 'name', container: true },
  module: { kind: 'пространство имён' as const, nameField: 'name', container: true },
  method: { kind: 'метод' as const, nameField: 'name' },
  singleton_method: { kind: 'метод' as const, nameField: 'name' },
};
