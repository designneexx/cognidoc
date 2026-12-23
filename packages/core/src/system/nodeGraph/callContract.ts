import type { AtomicNode } from '@cognidoc/contracts';
import type { SyntaxNode } from '../../syntax/node';
import type { Context, Neighbour } from './context';

export type CallContract = {
  signature: string;
  parameters: string[];
  result?: string;
  toLine: number;
};

const callable = new Set(['функция', 'метод', 'конструктор']);
const typeKinds = new Set(['тип', 'интерфейс', 'класс', 'перечисление', 'структура', 'запись']);

/** Идём к тому же диапазону, который выбрал разборщик объявлений. Перегрузки
 * и одноимённые методы можно различить даже при сдвиге номеров строк. */
function declaration(tree: SyntaxNode, node: AtomicNode, source: string): SyntaxNode | undefined {
  if (tree.startPosition.row + 1 > node.fromLine || tree.endPosition.row + 1 < node.toLine) return;
  if (
    tree.parent &&
    tree.startPosition.row + 1 === node.fromLine &&
    tree.endIndex - tree.startIndex === source.length &&
    tree.text === source
  )
    return tree;
  for (const child of tree.namedChildren) {
    const match = declaration(child, node, source);
    if (match) return match;
  }
}

/** Только явные части контракта. Отсутствие аннотации не означает void. */
export function callContract(
  tree: SyntaxNode | undefined,
  node: AtomicNode,
  source: string,
): CallContract | undefined {
  if (!tree || node.incomplete || !callable.has(node.kind)) return;
  const outer = declaration(tree, node, source);
  if (!outer) return;
  let fn = outer;
  if (fn.type === 'export_statement') fn = fn.childForFieldName('declaration') ?? fn;
  if (fn.type === 'decorated_definition') fn = fn.childForFieldName('definition') ?? fn;
  if (['lexical_declaration', 'variable_declaration'].includes(fn.type))
    fn = fn.namedChildren.find((child) => child.type === 'variable_declarator') ?? fn;
  if (fn.type === 'variable_declarator') fn = fn.childForFieldName('value') ?? fn;
  const list =
    fn.childForFieldName('parameters') ??
    fn.childForFieldName('declarator')?.childForFieldName('parameters');
  const single = fn.childForFieldName('parameter');
  if (!list && !single) return;
  const args = list ? list.namedChildren : single ? [single] : [];
  const result =
    fn.childForFieldName('return_type') ??
    fn.childForFieldName('result') ??
    fn.childForFieldName('returns') ??
    fn.childForFieldName('type');
  const body = fn.childForFieldName('body');
  const signature = source.slice(0, (body?.startIndex ?? fn.endIndex) - outer.startIndex).trimEnd();
  // Слишком длинные объявления уже представлены пронумерованным исходником.
  if (!signature || signature.length > 1800) return;
  return {
    signature,
    parameters: args.filter((a) => !a.type.includes('comment')).map((a) => a.text),
    result: result?.text.replace(/^:\s*/, ''),
    toLine: node.fromLine + signature.split('\n').length - 1,
  };
}

/** Ссылки на типы берём только из разрешённых рёбер, включая псевдонимы
 * импорта. У загруженного снимка может быть лишь первая строка сигнатуры. */
export function contractLinks(
  ctx: Context,
  node: AtomicNode,
  toLine: number = node.toLine,
): Neighbour[] {
  if (!callable.has(node.kind)) return [];
  const links = (ctx.neighbours.get(node.id) ?? []).filter(
    ({ incoming, node: target, edge }) =>
      !incoming &&
      edge.kind === 'uses' &&
      edge.line <= toLine &&
      typeKinds.has(target.kind) &&
      !target.external &&
      !target.test &&
      target.role !== 'excluded',
  );
  const unique = new Map<string, Neighbour>();
  for (const link of links.sort((a, b) => a.edge.line - b.edge.line))
    if (!unique.has(link.node.id)) unique.set(link.node.id, link);
  return [...unique.values()];
}
