import { cppDecls, cppImports } from './languages/cpp';
import { csDecls, csImports } from './languages/csharp';
import { goDecls, goImports } from './languages/go';
import { javaDecls, javaImports } from './languages/java';
import { jsDecls, jsImports, jsVariableKind } from './languages/js';
import { phpDecls, phpImports } from './languages/php';
import { pyDecls, pyImports } from './languages/python';
import { rubyDecls, rubyImports } from './languages/ruby';
import { rustDecls, rustImports } from './languages/rust';
import { declOf, nameOf, walk, type SyntaxNode } from './node';
import type { SyntaxDecl, SyntaxImport, SyntaxKind, SyntaxLanguage } from './types';

/**
 * SyntaxModel. Сопоставление узлов Tree-sitter с объявлениями Cognidoc.
 *
 * У грамматик разная структура: `class_declaration` в TypeScript, `class` в Ruby,
 * `type_spec` в Go. Поэтому сопоставление задаётся таблицей на язык, а общий
 * обход один. Иначе пришлось бы писать десять обходчиков, и они разошлись бы
 * в трактовке вложенности, владельца и диапазонов — то есть ровно в том,
 * что должно быть одинаковым.
 *
 * Владелец считается по стеку контейнеров, а не по имени: метод `run`
 * в двух классах — два разных объявления, и объединять их нельзя.
 */

export type DeclRule = {
  kind: SyntaxKind;
  nameField?: string;
  nameTypes?: string[];
  /** Имя берётся из дочернего узла этого типа: `type_spec`, `declarator`. */
  via?: string;
  /** …или из дочернего поля: в части грамматик имя лежит в поле, а тип другой. */
  viaField?: string;
  nameFrom?: (node: SyntaxNode) => string;
  /** Вид зависит от содержимого: объявление в классе C++ может быть методом. */
  kindFrom?: (node: SyntaxNode) => SyntaxKind;
  /** Владелец не по стеку, а из узла: приёмник метода в Go. */
  ownerFrom?: (node: SyntaxNode) => string;
  /** Внутри владельца это метод, а не свободная функция: Python, Rust. */
  methodWhenOwned?: boolean;
  container?: boolean;
  /** Не объявление, а владелец для вложенных: у Rust `impl` своего имени не даёт. */
  ownerOnly?: boolean;
  /** Узел этого типа уже разобран родителем: повторно не объявляем. */
  skipIfParent?: string;
  /** Ребёнок этого типа не должен объявляться отдельно: диапазон уже взят. */
  absorb?: string;
  /** Только на верхнем уровне: локальные переменные — не сущности. */
  topLevel?: boolean;
};

export type LanguageSpec = {
  decls: Record<string, DeclRule>;
  imports: (node: SyntaxNode) => SyntaxImport[];
};

const JS_RULE: DeclRule = {
  kind: 'переменная',
  nameField: 'name',
  topLevel: true,
};

export const SPECS: Record<SyntaxLanguage, LanguageSpec> = {
  typescript: { decls: { ...jsDecls, variable_declarator: JS_RULE }, imports: jsImports },
  tsx: { decls: { ...jsDecls, variable_declarator: JS_RULE }, imports: jsImports },
  javascript: { decls: { ...jsDecls, variable_declarator: JS_RULE }, imports: jsImports },
  python: { decls: pyDecls, imports: pyImports },
  go: { decls: goDecls, imports: goImports },
  java: { decls: javaDecls, imports: javaImports },
  csharp: { decls: csDecls, imports: csImports },
  cpp: { decls: cppDecls, imports: cppImports },
  rust: { decls: rustDecls, imports: rustImports },
  php: { decls: phpDecls, imports: phpImports },
  ruby: { decls: rubyDecls, imports: rubyImports },
};

type Resolved = {
  name: string;
  kind: SyntaxKind;
  container: boolean;
  ownerOnly: boolean;
  absorb?: string;
};

function nameOfRule(node: SyntaxNode, rule: DeclRule): string {
  const byField = rule.viaField ? node.childForFieldName(rule.viaField) : null;
  const via =
    byField ?? (rule.via ? node.namedChildren.find((child) => child.type === rule.via) : null);

  if (rule.nameFrom && via) {
    const name = rule.nameFrom(via);
    if (name) return name;
  }

  if (via) {
    // У большинства грамматик имя лежит в поле `name`; правило может его
    // не указывать, и тогда пустое имя молча съедало бы объявление.
    const name = nameOf(via, rule.nameField ?? 'name', rule.nameTypes);
    if (name) return name;

    // `impl Task`: выбранный дочерний узел сам является именем, поля у него нет.
    return via.text.trim();
  }

  return nameOf(node, rule.nameField, rule.nameTypes);
}

function resolve(node: SyntaxNode, rule: DeclRule): Resolved | undefined {
  if (rule.skipIfParent && node.parent?.type === rule.skipIfParent) return undefined;

  const name = nameOfRule(node, rule);
  if (!name) return undefined;

  return {
    name,
    kind: rule.kindFrom ? rule.kindFrom(node) : rule.kind,
    container: rule.container === true,
    ownerOnly: rule.ownerOnly === true,
    ...(rule.absorb ? { absorb: rule.absorb } : {}),
  };
}

export type ExtractParams = {
  root: SyntaxNode;
  content: string;
  spec: LanguageSpec;
  /** Диапазоны ошибок: объявление, пересекающее их, помечается неполным. */
  errors: { fromIndex: number; toIndex: number }[];
};

function touches(node: SyntaxNode, errors: ExtractParams['errors']): boolean {
  if (node.hasError || node.isMissing) return true;

  return errors.some((range) => node.startIndex < range.toIndex && node.endIndex > range.fromIndex);
}

/** Вид переменной в JS/TS зависит от значения: стрелка — это функция. */
function jsKind(node: SyntaxNode, fallback: SyntaxKind): SyntaxKind {
  if (node.type !== 'variable_declarator') return fallback;

  return jsVariableKind(node, node.parent?.type ?? '');
}
/** Обёртки, которые не меняют уровня объявления: `export const x = 1`. */
const WRAPPERS = new Set(['export_statement', 'lexical_declaration', 'variable_declaration']);

/**
 * Объявлено ли это на верхнем уровне файла.
 *
 * Считать по глубине нельзя: `export const x` лежит на третьем уровне дерева
 * (`program → export_statement → lexical_declaration → declarator`), но
 * объявлено снаружи. Поэтому обёртки проходятся насквозь, и вопрос ставится
 * о том, дошли ли мы до корня.
 */
function isTopLevel(node: SyntaxNode): boolean {
  let current = node.parent;

  while (current && WRAPPERS.has(current.type)) current = current.parent;

  return !current || current.parent === null;
}

/**
 * Самый внешний узел объявления.
 *
 * `const run = () => 1` — объявление целиком, вместе с `const`; узел
 * `variable_declarator` содержит только `run = () => 1`, и сигнатура
 * в документации теряла бы ключевое слово. `export` по той же причине
 * входит в диапазон. Несколько объявителей в одном `const` не расширяются:
 * у них общий родитель, и диапазоны наложились бы друг на друга.
 */
function outerOf(node: SyntaxNode): SyntaxNode {
  let outer = node;
  const parent = node.parent;

  if (parent && (parent.type === 'lexical_declaration' || parent.type === 'variable_declaration')) {
    const declarators = parent.namedChildren.filter(
      (child) => child.type === 'variable_declarator',
    );
    if (declarators.length === 1) outer = parent;
  }

  const next = outer.parent;
  if (next?.type === 'export_statement' && next.namedChildren.length === 1) outer = next;

  return outer;
}

export function extractDecls(params: ExtractParams): SyntaxDecl[] {
  const found: SyntaxDecl[] = [];
  const seen = new Set<string>();
  const skipped = new Set<SyntaxNode>();
  /** Стек объявлений: по нему видно, объявлено ли что-то внутри другого. */
  const stack: SyntaxDecl[] = [];

  const visit = (node: SyntaxNode, owner: string | undefined, depth: number): void => {
    let nextOwner = owner;
    let pushed = false;

    if (!skipped.has(node)) {
      const rule = params.spec.decls[node.type];
      const resolved = rule ? resolve(node, rule) : undefined;
      const allowed = rule && !(rule.topLevel === true && !isTopLevel(node));

      if (rule && resolved && allowed) {
        const owned = rule.ownerFrom ? rule.ownerFrom(node) || owner : owner;
        const kind = rule.methodWhenOwned && owned ? 'метод' : jsKind(node, resolved.kind);

        if (!resolved.ownerOnly) {
          const key = `${kind}:${resolved.name}:${node.startIndex}`;

          if (!seen.has(key)) {
            seen.add(key);
            /**
             * `export function run()` объявлением является целиком, вместе
             * с `export`: без него сигнатура в документации неполна, а
             * читатель не знает, доступна ли сущность снаружи.
             */
            const outer = outerOf(node);

            const decl = declOf(outer, params.content, {
              name: resolved.name,
              kind,
              ...(owned ? { owner: owned } : {}),
              // Вложенность — по стеку объявлений, а не по глубине дерева:
              // `export class` лежит внутри `export_statement`, но объявлен
              // на верхнем уровне файла, и вложенным не является.
              nested: stack.length > 0,
              incomplete: touches(node, params.errors) || touches(outer, params.errors),
            });

            if (kind === 'функция' || kind === 'метод' || kind === 'конструктор') {
              const fn =
                node.type === 'variable_declarator'
                  ? node.childForFieldName('value')
                  : node.type === 'decorated_definition'
                    ? node.childForFieldName('definition')
                    : node;
              const body = fn?.childForFieldName('body');
              if (body) decl.body = { from: body.startIndex, to: body.endIndex };
            }
            found.push(decl);
            stack.push(decl);
            pushed = true;
          }
        }

        if (resolved.container || resolved.ownerOnly) nextOwner = resolved.name;
        if (resolved.absorb) {
          for (const child of node.namedChildren) {
            if (child.type === resolved.absorb) skipped.add(child);
          }
        }
      }
    }

    for (const child of node.namedChildren) visit(child, nextOwner, depth + 1);

    if (pushed) stack.pop();
  };

  visit(params.root, undefined, 0);

  return found;
}

export function extractImportsOf(params: { root: SyntaxNode; spec: LanguageSpec }): SyntaxImport[] {
  const found = new Map<string, SyntaxImport>();

  walk(params.root, (node) => {
    for (const item of params.spec.imports(node)) {
      const key = `${item.form}:${item.specifier}`;
      if (!found.has(key)) found.set(key, item);
    }
  });

  return [...found.values()];
}
