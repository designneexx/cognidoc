import type { DeclRule } from '../extract';
import type { SyntaxNode } from '../node';
import type { SyntaxImport } from '../types';

/**
 * Go.
 *
 * Импортируется пакет, а не файл, и имя пакета — строка в спецификаторе.
 * Блочная и одиночная формы дают одно и то же: `import_spec` есть в обеих.
 */

function specifierOf(node: SyntaxNode): string {
  const path = node.childForFieldName('path');

  return (path?.text ?? '').replace(/^["'`]/, '').replace(/["'`]$/, '');
}

export function goImports(node: SyntaxNode): SyntaxImport[] {
  if (node.type !== 'import_spec') return [];
  const specifier = specifierOf(node);

  return specifier ? [{ specifier, form: 'static' }] : [];
}

/** Приёмник метода: `func (t *Task) Run()` → `Task`. */
function receiverType(node: SyntaxNode): string {
  const receiver = node.childForFieldName('receiver');
  if (!receiver) return '';

  // Указатель (`*Task`) и пакетное имя (`pkg.Task`) заворачивают тип на два-три
  // уровня, поэтому обход рекурсивный: плоский поиск пропускал оба случая.
  const find = (current: SyntaxNode): string => {
    if (current.type === 'type_identifier') return current.text;

    for (const child of current.namedChildren) {
      const found = find(child);
      if (found) return found;
    }

    return '';
  };

  return find(receiver);
}

export const goDecls: Record<string, DeclRule> = {
  function_declaration: { kind: 'функция' as const, nameField: 'name' },
  method_declaration: {
    kind: 'метод' as const,
    nameField: 'name',
    ownerFrom: receiverType,
  },
  type_declaration: { kind: 'тип' as const, via: 'type_spec' },
  type_spec: {
    kind: 'тип' as const,
    nameField: 'name',
    container: true,
    skipIfParent: 'type_declaration',
  },
  const_declaration: { kind: 'константа' as const, via: 'const_spec' },
  var_declaration: { kind: 'переменная' as const, via: 'var_spec' },
};
