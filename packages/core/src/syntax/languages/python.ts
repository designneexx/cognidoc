import type { SyntaxNode } from '../node';
import type { SyntaxImport } from '../types';

/**
 * Python.
 *
 * Декоратор входит в объявление, а не висит рядом: `decorated_definition`
 * охватывает и его, и саму функцию. Поэтому диапазон берётся у внешнего узла —
 * иначе сниппет функции терял бы `@property`, без которого её смысл другой.
 */

function moduleOf(node: SyntaxNode): string {
  const module = node.childForFieldName('module');
  if (module) return module.text;

  const text = node.text.trim();
  const at = text.indexOf(' import');

  return at > 0
    ? text
        .slice(0, at)
        .replace(/^from\s+/, '')
        .trim()
    : '';
}

export function pyImports(node: SyntaxNode): SyntaxImport[] {
  if (node.type === 'import_statement') {
    // `import a.b as c, d` — каждый модуль отдельной ссылкой.
    return node.namedChildren
      .filter((child) => child.type === 'dotted_name' || child.type === 'aliased_import')
      .map((child) => child.text.split(/\s+as\s+/)[0]?.trim() ?? '')
      .filter((item) => item.length > 0)
      .map((specifier) => ({ specifier, form: 'static' as const }));
  }

  if (node.type === 'import_from_statement') {
    const module = moduleOf(node);

    return module ? [{ specifier: module, form: 'static' }] : [];
  }

  return [];
}

export const pyDecls = {
  class_definition: { kind: 'класс' as const, nameField: 'name', container: true },
  function_definition: { kind: 'функция' as const, nameField: 'name', methodWhenOwned: true },
  decorated_definition: {
    kind: 'функция' as const,
    viaField: 'definition',
    methodWhenOwned: true,
    absorb: 'function_definition',
  },
};
