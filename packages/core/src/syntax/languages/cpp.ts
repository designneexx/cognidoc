import type { DeclRule } from '../extract';
import type { SyntaxNode } from '../node';
import type { SyntaxImport } from '../types';

/**
 * C++.
 *
 * `#include` — директива препроцессора, а не импорт: что именно попадёт
 * в перевод, зависит от путей включения и макросов, и одним деревом это
 * не устанавливается. Спецификатор сохраняется как есть (`<vector>`,
 * `"core.hpp"`), а форма `include` говорит потребителю, что цель не доказана.
 */

function includeSpecifier(node: SyntaxNode): { specifier: string; local: boolean } | undefined {
  const target = node.namedChildren.find(
    (child) => child.type === 'string_literal' || child.type === 'system_lib_string',
  );
  if (!target) return undefined;

  const specifier = target.text.replace(/^["<]/, '').replace(/[">]$/, '').trim();
  if (!specifier) return undefined;

  // Кавычки — заголовок проекта, угловые скобки — системный.
  return { specifier, local: target.type === 'string_literal' };
}

export function cppImports(node: SyntaxNode): SyntaxImport[] {
  if (node.type !== 'preproc_include') return [];
  const found = includeSpecifier(node);

  return found ? [{ specifier: found.specifier, form: 'include', local: found.local }] : [];
}

/** Имя объявителя: `void run(int)` → `run`, в том числе через указатель. */
function declaratorName(node: SyntaxNode): string {
  let current: SyntaxNode | null = node;

  for (let depth = 0; current && depth < 8; depth++) {
    if (current.type === 'identifier' || current.type === 'field_identifier') return current.text;
    if (current.type === 'destructor_name') return current.text;
    if (current.type === 'qualified_identifier') return current.namedChildren.at(-1)?.text ?? '';

    current = current.childForFieldName('declarator') ?? current.namedChildren[0] ?? null;
  }

  return '';
}

export { declaratorName };

/** В классе `void run();` — метод, `int count;` — поле; различает их объявитель. */
function isMethodDeclaration(node: SyntaxNode): boolean {
  const declarator = node.childForFieldName('declarator') ?? node.namedChildren.at(-1);
  if (!declarator) return false;

  return (
    declarator.type.includes('function_declarator') || declarator.type === 'function_definition'
  );
}

/** `void Svc::run()` объявлен в классе `Svc`, а не в пространстве имён. */
function qualifiedOwner(node: SyntaxNode): string {
  const declarator = node.childForFieldName('declarator') ?? node.namedChildren.at(-1);
  if (!declarator) return '';

  const qualified =
    declarator.type === 'qualified_identifier'
      ? declarator
      : declarator.namedChildren.find((child) => child.type === 'qualified_identifier');
  if (!qualified) return '';

  return qualified.namedChildren[0]?.text ?? '';
}

export const cppDecls: Record<string, DeclRule> = {
  namespace_definition: { kind: 'пространство имён' as const, nameField: 'name', container: true },
  class_specifier: { kind: 'класс' as const, nameField: 'name', container: true },
  struct_specifier: { kind: 'структура' as const, nameField: 'name', container: true },
  union_specifier: { kind: 'структура' as const, nameField: 'name', container: true },
  enum_specifier: { kind: 'перечисление' as const, nameField: 'name', container: true },
  function_definition: {
    kind: 'функция' as const,
    viaField: 'declarator',
    nameFrom: declaratorName,
    ownerFrom: qualifiedOwner,
    methodWhenOwned: true,
  },
  field_declaration: {
    kind: 'поле' as const,
    viaField: 'declarator',
    nameFrom: declaratorName,
    kindFrom: (node) => (isMethodDeclaration(node) ? 'метод' : 'поле'),
  },
};
