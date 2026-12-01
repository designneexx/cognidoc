import type { SyntaxNode } from '../node';
import type { SyntaxImport } from '../types';

/**
 * Rust.
 *
 * `mod scanner;` — не импорт, а объявление соседнего файла: разбор путей
 * превращает его в `./scanner`, как это уже делал прежний адаптер. `use`
 * приносит путь внутри крейта и остаётся обычной ссылкой.
 */

export function rustImports(node: SyntaxNode): SyntaxImport[] {
  if (node.type === 'mod_item') {
    const hasBody = node.namedChildren.some((child) => child.type === 'declaration_list');
    if (hasBody) return [];

    const name = node.childForFieldName('name');

    return name ? [{ specifier: `./${name.text}`, form: 'mod' }] : [];
  }

  if (node.type === 'use_declaration') {
    const target = node.namedChildren.find((child) => child.type !== 'visibility_modifier');
    const specifier = (target?.text ?? '').replace(/\s+/g, '').replace(/;$/, '');

    return specifier ? [{ specifier, form: 'use' }] : [];
  }

  return [];
}

export const rustDecls = {
  function_item: { kind: 'функция' as const, nameField: 'name', methodWhenOwned: true },
  struct_item: { kind: 'структура' as const, nameField: 'name', container: true },
  enum_item: { kind: 'перечисление' as const, nameField: 'name', container: true },
  trait_item: { kind: 'интерфейс' as const, nameField: 'name', container: true },
  type_item: { kind: 'тип' as const, nameField: 'name' },
  mod_item: { kind: 'пространство имён' as const, nameField: 'name', container: true },
  const_item: { kind: 'константа' as const, nameField: 'name' },
  static_item: { kind: 'переменная' as const, nameField: 'name' },
  impl_item: { kind: 'класс' as const, viaField: 'type', ownerOnly: true },
};
